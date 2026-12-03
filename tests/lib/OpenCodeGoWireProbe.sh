#!/bin/sh
# OpenCodeGoWireProbe.sh — run INSIDE the Lima guest (pipe it to `limactl shell <vm> sh -s`). No provider, no credential, no network egress:
# the installed OpenCode harness (the one Sentry's `opencode` stack launches) is configured exactly the way Sentry configures provider `opencode-go`
# (catalog mode: only options.baseURL + a dummy apiKey) and pointed at a LOOPBACK recorder, with an isolated HOME and blackholed proxies.
#   probe 1 records what OpenCode actually sends: path, model, stream, tools, auth header presence, reasoning effort, header NAMES (never values).
#   probe 2 answers with a Responses stream whose usage is known and records how OpenCode maps it (the harness's usage fields: input excludes cache,
#           output excludes reasoning), which is what Sentry reports.
# Output: lines `PROBE1:<json>` and `PROBE2:<json>`; exit status 0 when both probes ran.
set -u
OC="${SENTRY_OPENCODE_BINARY:-$HOME/.local/share/sentry/demo-data/tools/opencode/node_modules/.bin/opencode}"
MODEL="${PROBE_MODEL:-opencode-go/muse-spark-1.3-contributor}"
W=$(mktemp -d); H=$W/home; mkdir -p "$H" "$W/work"
run_oc() {  # $1 = port, remaining = extra opencode args
  P=$1; shift
  CFG="{\"provider\":{\"opencode-go\":{\"options\":{\"baseURL\":\"http://127.0.0.1:$P\",\"apiKey\":\"sentry-proxy-dummy\"}}}}"
  ( cd "$W/work" && HOME="$H" XDG_CONFIG_HOME="$H/c" XDG_DATA_HOME="$H/d" XDG_CACHE_HOME="$H/k" HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 NO_PROXY=127.0.0.1 OPENCODE_CONFIG_CONTENT="$CFG" timeout 90 "$OC" run "$@" -m "$MODEL" "say hi" ) > "$W/out.txt" 2>&1
}
cat > "$W/rec.mjs" <<'EOF'
import http from 'node:http'; import { writeFileSync } from 'node:fs'
const log = []
http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { let j = {}; try { j = JSON.parse(b) } catch {}
  log.push({ method: req.method, path: req.url, headerNames: Object.keys(req.headers).sort(), hasAuth: Boolean(req.headers.authorization), model: j.model, stream: j.stream, store: j.store, toolCount: Array.isArray(j.tools) ? j.tools.length : 0, reasoningEffort: j.reasoning && j.reasoning.effort, bodyKeys: Object.keys(j).sort() })
  writeFileSync(process.argv[3], JSON.stringify(log)); res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'probe-stop' } })) }) }).listen(Number(process.argv[2]), '127.0.0.1')
EOF
cat > "$W/usage.mjs" <<'EOF'
import http from 'node:http'
const sse = (res, ev) => res.write('event: ' + ev.type + '\ndata: ' + JSON.stringify(ev) + '\n\n')
http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
  res.writeHead(200, { 'content-type': 'text/event-stream' }); const model = 'muse-spark-1.3-contributor'
  sse(res, { type: 'response.created', response: { id: 'resp_1', created_at: 1700000000, model, status: 'in_progress' } })
  sse(res, { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } })
  sse(res, { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'OK' })
  sse(res, { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] } })
  sse(res, { type: 'response.completed', response: { id: 'resp_1', created_at: 1700000000, model, status: 'completed', incomplete_details: null, usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 200 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 60 }, total_tokens: 1100 } } })
  res.end() }) }).listen(Number(process.argv[2]), '127.0.0.1')
EOF
node "$W/rec.mjs" 18771 "$W/log.json" & S1=$!; sleep 1
run_oc 18771 --variant low; kill $S1 2>/dev/null
printf 'PROBE1:%s\n' "$(cat "$W/log.json" 2>/dev/null || echo '[]')"
node "$W/usage.mjs" 18772 & S2=$!; sleep 1
run_oc 18772 --format json; kill $S2 2>/dev/null
FIN=$(grep -o '"type":"step-finish".*' "$W/out.txt" | head -1)
TOK=$(printf '%s' "$FIN" | sed -n 's/.*"tokens":\({[^}]*{[^}]*}[^}]*}\).*/\1/p')
printf 'PROBE2:%s\n' "${TOK:-null}"
rm -rf "$W"
