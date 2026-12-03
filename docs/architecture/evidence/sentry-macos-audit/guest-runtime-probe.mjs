// REAL RUNTIME (Lima guest, installed demo-source dist) with a DISPOSABLE data root and a disposable fixture.
// Transport: runtime stdio RPC through limactl (the same launch the macOS Desktop uses).
// NOT the production CLI/broker path. No provider, no run start, no operator project is touched.
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';

const INSTANCE = 'nexus-a1-linux';
const stamp = Date.now().toString(36);
const GUEST_DIR = `/tmp/sentry-audit-${stamp}`; // disposable guest dir: fixture + data root
const FIXTURE = `${GUEST_DIR}/fixture-A`;
const DATA = `${GUEST_DIR}/data`;
const out = {};

const sh = (script) => {
  const r = spawnSync('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'sh', '-c', script], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('guest sh failed: ' + (r.stderr || '').slice(0, 300));
  return r.stdout;
};

const entry = sh('printf %s "$HOME/.local/share/sentry/demo-source/apps/runtime/dist/host.js"').trim();
sh(`mkdir -p ${FIXTURE}/src ${FIXTURE}/node_modules/dep ${DATA} && printf 'a-v1' > ${FIXTURE}/src/a.txt && printf 'b-v1' > ${FIXTURE}/src/b.txt && printf '# A' > ${FIXTURE}/README.md && printf 'x' > ${FIXTURE}/node_modules/dep/i.js && printf 'l' > ${FIXTURE}/t.log`);

const child = spawn('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'node', entry, '--stdio', '--data-root', DATA], { stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', (d) => (stderr += d.toString().slice(0, 500)));
const rl = createInterface({ input: child.stdout });
const pending = new Map();
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'response' && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
let n = 0;
const call = (method, params = {}, timeoutMs = 60000) =>
  new Promise((resolve, reject) => {
    const id = 'audit_' + ++n;
    const t = setTimeout(() => reject(new Error('timeout ' + method)), timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ type: 'request', id, method, params }) + '\n');
  });
const mask = (v) => JSON.parse(JSON.stringify(v).replace(/(rev|proj|run|ctx)_[0-9A-HJKMNP-TV-Z]{26}/g, '$1_<id>').replace(new RegExp(GUEST_DIR.replace(/[/\\]/g, '\\$&'), 'g'), '<guest-tmp>'));

try {
  const hello = await call('runtime.hello');
  out.hello = { ok: hello.ok, nodeVersion: hello.result?.nodeVersion, platform: hello.result?.platform, isWsl: hello.result?.isWsl, dataRootIsDisposable: hello.result?.dataRoot === DATA, runtimeVersion: hello.result?.runtimeVersion };
  const add = await call('projects.add', { sourcePath: FIXTURE });
  out.add = { ok: add.ok, error: add.error?.code, keys: add.ok ? Object.keys(add.result) : undefined };
  const pid = add.result.project.id;
  const R1 = add.result.revision.id;
  out.R1 = { hashVersion: add.result.revision.hashVersion, stats: add.result.revision.stats };
  sh(`printf 'a-v2' > ${FIXTURE}/src/a.txt && rm ${FIXTURE}/src/b.txt && printf 'c-v2' > ${FIXTURE}/src/c.txt`);
  const u2 = await call('projects.update', { projectId: pid });
  const R2 = u2.result.revision.id;
  const u2b = await call('projects.update', { projectId: pid }); // identical content
  const R2b = u2b.result.revision.id;
  const revs = await call('projects.revisions', { projectId: pid });
  const get = await call('projects.get', { projectId: pid });
  out.updates = {
    newIdOnChange: R2 !== R1,
    newIdOnIdenticalUpdate: R2b !== R2,
    identicalUpdateSameContentHash: u2b.result.revision.contentHash === u2.result.revision.contentHash,
    changedUpdateDifferentContentHash: u2.result.revision.contentHash !== add.result.revision.contentHash,
    revisionCount: revs.result.length,
    revisionOrder: revs.result.map((r) => [R1, R2, R2b].indexOf(r.id)),
    currentIsLatest: get.result.revision.id === R2b,
    listedRevisionKeys: Object.keys(revs.result[0]),
  };
  // retained material exists in the guest for R1 and has R1 bytes
  const r1a = sh(`cat ${DATA}/projects/${pid}/revisions/${R1}/src/a.txt`);
  const r2a = sh(`cat ${DATA}/projects/${pid}/revisions/${R2}/src/a.txt`);
  out.retention = { r1Bytes: r1a, r2Bytes: r2a, excludedNodeModulesAbsentInRetained: sh(`test -e ${DATA}/projects/${pid}/revisions/${R1}/node_modules && echo present || echo absent`).trim(), logExcluded: sh(`test -e ${DATA}/projects/${pid}/revisions/${R1}/t.log && echo present || echo absent`).trim() };
  // errors: unknown project, relative source, missing source, not-a-directory
  const bogus = await call('projects.update', { projectId: 'proj_00000000000000000000000000' });
  const rel = await call('projects.update', { projectId: pid, sourcePath: 'relative/path' });
  const missing = await call('projects.update', { projectId: pid, sourcePath: `${GUEST_DIR}/nope` });
  const afterErr = await call('projects.revisions', { projectId: pid });
  out.updateErrors = { unknownProject: bogus.error?.code, relativePath: rel.error?.code, missingPath: missing.error?.code, revisionCountUnchanged: afterErr.result.length === revs.result.length };
  // size limit constant from the installed transport bundle
  out.exportLimit = sh(`grep -rho "RUNTIME_EXPORT_MAX_RAW_BYTES = [0-9_]*" ${entry.replace('/apps/runtime/dist/host.js', '')}/packages/runtime-protocol/dist/transport.js | head -1`).trim();
  await call('runtime.shutdown').catch(() => undefined);
} catch (e) {
  out.error = String(e.message || e);
} finally {
  try { child.kill(); } catch {}
  // remove ONLY the disposable guest dir created above
  try { sh(`case "${GUEST_DIR}" in /tmp/sentry-audit-*) rm -rf "${GUEST_DIR}";; esac`); out.cleanedUp = true; } catch (e) { out.cleanedUp = String(e.message); }
  out.stderrTail = mask(stderr.slice(0, 200));
}
writeFileSync(new URL('./guest-runtime-results.json', import.meta.url), JSON.stringify(mask(out), null, 1));
console.log(JSON.stringify(mask(out), null, 1));
process.exit(0);
