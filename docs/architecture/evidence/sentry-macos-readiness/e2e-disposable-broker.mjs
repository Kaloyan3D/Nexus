// Disposable CLI -> Desktop broker -> Lima runtime write-path verification.
//
// REAL (product code, unmodified, built from the audited source):
//   * the macOS launcher `sentry cli` -> apps/cli/dist/index.js (frontend/broker transport)
//   * SentryCliServer (broker), dispatchDesktopCommand (router), DesktopApplicationService,
//     ProviderCredentialService, createHostPlatform -> macos-lima-platform -> StdioRuntimeClient
//   * the runtime (SentryRuntimeHost: ProjectManager, RunCoordinator, SQLite) running in the Lima guest
// NOT the real thing (explicit):
//   * the Electron main process / renderer is NOT started (headless composition mirroring bootstrapDesktop,
//     with an in-memory fake safeStorage); so Keychain, windows, IPC are not exercised
//   * agents are DETERMINISTIC FAKES injected by a TEST-ONLY runtime entry (prototype patch in a disposable
//     guest file); no provider, no network, no credentials. The injected runs still report executionKind
//     'production' / exportKind 'sentry.agent-run', see report.
//   * runtime entry is a disposable file; the installed host.js is not used or modified
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, mkdtempSync, appendFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const B = process.env.SENTRY_B; // scratch copy: built dist of the audited source (operator's host build)
const OUT = process.env.E2E_OUT;
const OPERATOR_SENTRY = process.env.OPERATOR_SENTRY; // operator tree, used ONLY for read-only before/after snapshots
const INSTANCE = 'nexus-a1-linux';
const REAL_HOME = homedir();
process.env.LIMA_HOME = process.env.LIMA_HOME ?? join(REAL_HOME, '.lima');
const stamp = Date.now().toString(36);
const D = mkdtempSync('/tmp/snd-'); // short: unix socket path limit
const D_HOME = join(D, 'home');
const D_TMP = join(D, 'tmp');
mkdirSync(D_HOME, { recursive: true });
mkdirSync(D_TMP, { recursive: true });
const FIX = join(REAL_HOME, `sentry-e2e-fixtures-${stamp}`); // host fixtures under $HOME so the read-only guest mount sees them
const GUEST_DIR = `/tmp/sentry-e2e-${stamp}`;
const GUEST_DATA = `${GUEST_DIR}/data`;
const GUEST_CTRL = `${GUEST_DIR}/ctrl`;
const GUEST_ENTRY = `${GUEST_DIR}/fake-host.mjs`;

const results = { stamp, checks: [], identity: {} };
const brokerLog = [];
const rec = (id, ok, detail) => {
  results.checks.push({ id, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + id + (detail === undefined ? '' : ' ' + JSON.stringify(detail).slice(0, 220)));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mask = (v) =>
  JSON.parse(
    JSON.stringify(v)
      .replace(/(rev|proj|run|find|ctx|snap|arun|dop)_[0-9A-HJKMNP-TV-Z]{26}/g, '$1_<id>')
      .split(REAL_HOME).join('<home>')
      .split(FIX).join('<fixtures>')
      .split(GUEST_DIR).join('<guest-tmp>')
      .split(D).join('<disposable-root>'),
  );
const sh = (script) => {
  const r = spawnSync('limactl', ['shell', '--workdir', '/tmp', INSTANCE, 'sh', '-c', script], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('guest sh failed: ' + (r.stderr || '').slice(0, 300));
  return r.stdout;
};
const sha = (s) => createHash('sha256').update(s).digest('hex');

// ---------- operator-state snapshot (READ-ONLY, real broker) ----------
function operatorSnapshot() {
  if (OPERATOR_SENTRY === undefined) return undefined;
  const run = (args) => {
    const r = spawnSync(join(OPERATOR_SENTRY, 'sentry'), ['cli', ...args, '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    try { return JSON.parse(r.stdout); } catch { return undefined; }
  };
  const list = run(['project', 'list']);
  if (!list?.ok) return undefined;
  const rows = list.data.projects.map((p) => {
    const rv = run(['project', 'revisions', p.projectId]);
    const rl = run(['run', 'list', p.projectId]);
    return [p.projectId, p.currentRevisionId, rv?.data?.revisions?.length, rl?.data?.runs?.length, p.state];
  });
  return { count: rows.length, digest: sha(JSON.stringify(rows)).slice(0, 16), rows: rows.length };
}

// ---------- guest: test-only runtime entry ----------
const GUEST_HOME = sh('printf %s "$HOME"').trim();
const SRC = `${GUEST_HOME}/.local/share/sentry/demo-source`;
const entrySource = `
// TEST-ONLY runtime entry (disposable). Imports the installed runtime unmodified and injects deterministic fakes.
process.env.SENTRY_QA_DEPTH = '0';
process.env.HTTP_PROXY = process.env.HTTPS_PROXY = process.env.ALL_PROXY = 'http://127.0.0.1:9';
import { readFileSync, unlinkSync } from 'node:fs';
const SRC = ${JSON.stringify(SRC)};
const CTRL = ${JSON.stringify(GUEST_CTRL)};
const rt = await import(SRC + '/apps/runtime/dist/runtime.js');
const eng = await import(SRC + '/packages/run-engine/dist/index.js');
const pm = await import(SRC + '/packages/project-manager/dist/index.js');
const origRun = eng.RunCoordinator.prototype.run;
eng.RunCoordinator.prototype.run = function (projectId, options) {
  const m = /E2E-SCENARIO:(\\w+)/.exec((options && options.instructions) || '');
  const scenario = m ? m[1] : 'success';
  this.registry = eng.createFakeHarnessRegistry(scenario === 'hold' ? 'timeout' : scenario);
  return origRun.call(this, projectId, options);
};
rt.SentryRuntimeHost.prototype.preRunGate = async function () { return { ready: true, warnings: [], stacks: [] }; };
pm.ProjectManager.prototype.fault = async function (stage) {
  let want;
  try { want = readFileSync(CTRL + '/fault', 'utf8').trim(); } catch { return; }
  if (want === stage) { try { unlinkSync(CTRL + '/fault'); } catch {} throw new Error('E2E INJECTED FAULT ' + stage); }
};
const args = process.argv.slice(2);
const i = args.indexOf('--data-root');
await rt.serveStdio(i >= 0 ? { dataRoot: args[i + 1] } : {});
`;
sh(`mkdir -p ${GUEST_DATA} ${GUEST_CTRL}`);
writeFileSync(join(D, 'fake-host.mjs'), entrySource);
sh(`cat > ${GUEST_ENTRY} <<'EOF_E2E'\n${entrySource}\nEOF_E2E`);

// ---------- host fixtures ----------
const A = join(FIX, 'A');
const BB = join(FIX, 'B');
mkdirSync(join(A, 'src'), { recursive: true });
mkdirSync(join(BB, 'src'), { recursive: true });
const w = (p, c) => writeFileSync(p, c);
w(join(A, 'README.md'), '# Fixture A\n');
w(join(A, 'package.json'), '{"name":"fx-a"}');
w(join(A, 'src', 'a.txt'), 'a-v1');
w(join(A, 'src', 'b.txt'), 'b-v1');
w(join(BB, 'README.md'), '# Fixture B\n');
w(join(BB, 'src', 'x.txt'), 'x-v1');

// ---------- headless Desktop composition (real modules) ----------
const imp = (p) => import(pathToFileURL(join(B, p)).href);
const { SentryCliServer } = await imp('apps/desktop/dist/main/cli-server.js');
const { dispatchDesktopCommand } = await imp('apps/desktop/dist/main/desktop-command-router.js');
const { DesktopApplicationService } = await imp('apps/desktop/dist/main/services/desktop-service.js');
const { ProviderCredentialService } = await imp('apps/desktop/dist/main/services/provider-credentials.js');
const { createHostPlatform } = await imp('apps/desktop/dist/main/platform/create-host-platform.js');
const { cliPipePath } = await imp('packages/shared/dist/index.js');
const { AGENT_STACKS } = await imp('packages/domain/dist/index.js');

const realEnv = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
process.env.HOME = D_HOME;
process.env.TMPDIR = D_TMP;
const PIPE = cliPipePath(); // derived exactly as the CLI will derive it from the same HOME/TMPDIR
process.env.HOME = realEnv.HOME;
process.env.TMPDIR = realEnv.TMPDIR;
const realPipe = cliPipePath();
rec('isolation.socket-distinct', PIPE !== realPipe && PIPE.startsWith(D), { disposable: mask(PIPE).split('/').pop().slice(0, 30), differsFromOperator: PIPE !== realPipe });

const credentials = new ProviderCredentialService({
  filePath: join(D, 'providers.json'),
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v) => Buffer.from('enc:' + v, 'utf8'),
    decryptString: (b) => b.toString('utf8').slice(4),
  },
});
await credentials.load();
const host = await createHostPlatform({
  platform: 'darwin',
  env: { SENTRY_LIMA_INSTANCE: INSTANCE, SENTRY_RUNTIME_ENTRY: GUEST_ENTRY },
  runtimeEntry: GUEST_ENTRY,
  dataRoot: GUEST_DATA,
});
const client = await host.createRuntimeClient();
const hello = await client.start();
results.identity.runtimeHello = mask({
  runtimeVersion: hello.runtimeVersion,
  platform: hello.platform,
  nodeVersion: hello.nodeVersion,
  isElectron: hello.isElectron,
  dataRootIsDisposable: hello.dataRoot === GUEST_DATA,
  execPath: hello.processExecPath,
});
rec('isolation.runtime-data-root-disposable', hello.dataRoot === GUEST_DATA && hello.platform === 'linux', { platform: hello.platform, node: hello.nodeVersion });
const service = new DesktopApplicationService({ runtime: client, host, credentials, agentStacks: [...AGENT_STACKS] });
await service.pushRuntimeConfiguration().catch(() => undefined);

let server;
const dropClients = new Set(); // client names whose connection is cut after dispatch (simulated transport failure)
const dispatch = async (command, payload) => {
  const keys = Object.keys(payload ?? {});
  const entry = { t: Date.now(), command, keys };
  brokerLog.push(entry);
  const result = await dispatchDesktopCommand(
    service,
    command,
    payload,
    { maintenanceActive: () => false, onRunCreated: () => undefined, cliStatus: () => server.status },
    { external: true },
  );
  entry.done = true;
  if (command === 'runs:start' && dropClients.size > 0) {
    // cut the connection of the declared client AFTER the runtime accepted the run, BEFORE the response is written
    for (const c of server.clients.values()) if (dropClients.has(c.name)) { entry.droppedAfterDispatch = true; c.socket.destroy(); }
  }
  return result;
};
server = new SentryCliServer({ pipePath: PIPE, productVersion: '2.0.1', dispatch, redactErrorText: (t) => service.redactSecretsFromText(t) });
const st = await server.start();
rec('broker.started', st.started === true, { started: st.started });

// ---------- CLI driver: the real macOS launcher ----------
const LAUNCHER = join(B, 'sentry');
function cli(args, { name = 'nova-e2e', env = {} } = {}) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env, HOME: D_HOME, TMPDIR: D_TMP + '/', SENTRY_CLI_CLIENT_NAME: name, ...env };
    delete childEnv.SENTRY_CLI_TRANSPORT;
    delete childEnv.SENTRY_CLI_PIPE_PATH;
    delete childEnv.SENTRY_LIMA_INSTANCE;
    delete childEnv.SENTRY_DATA_ROOT;
    const before = brokerLog.length;
    const p = spawn(LAUNCHER, ['cli', ...args, '--json'], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      let json;
      try { json = JSON.parse(out); } catch { json = undefined; }
      resolve({ code, json, stderr: err.slice(0, 300), brokerRequests: brokerLog.length - before, brokerCommands: brokerLog.slice(before).map((e) => e.command) });
    });
  });
}
const ok = (r) => r.json?.ok === true;
const errCode = (r) => r.json?.error?.code;

try {
  const operatorBefore = operatorSnapshot();
  results.operatorBefore = operatorBefore;

  // ===== 3. execution identity + 1. capabilities =====
  const verRun = spawnSync(LAUNCHER, ['cli', '--version'], { encoding: 'utf8', env: { ...process.env, HOME: D_HOME, TMPDIR: D_TMP + '/' } });
  const ver = { stdout: (verRun.stdout || '').trim() };
  const cap = await cli(['capabilities']);
  rec('1.capabilities', ok(cap) && cap.json.data.cliContractVersion === 1 && cap.json.data.ipcProtocolVersion === 1 && cap.json.data.features.targetedExecution && cap.json.data.features.retest && cap.json.data.asyncRunStart, {
    cliContractVersion: cap.json?.data?.cliContractVersion, ipc: cap.json?.data?.ipcProtocolVersion, productVersion: cap.json?.data?.productVersion,
  });
  rec('3.capabilities-carries-broker-welcome-product-version', cap.json?.data?.productVersion === '2.0.1', { productVersion: cap.json?.data?.productVersion, note: 'productVersion is only filled from the broker welcome frame' });
  const noBroker = await cli(['capabilities'], { env: { HOME: join(D, 'home2'), TMPDIR: join(D, 'tmp2') + '/' } });
  rec('3.negative-control-no-broker-no-direct-fallback', !ok(noBroker) && errCode(noBroker) === 'SENTRY_DESKTOP_NOT_RUNNING' && noBroker.code === 1 && !existsSync(join(D, 'home2', '.local')), { code: noBroker.code, error: errCode(noBroker), directDataCreated: existsSync(join(D, 'home2', '.local')) });
  const hasDirect = process.env.SENTRY_CLI_TRANSPORT;
  rec('3.no-direct-env', hasDirect === undefined || hasDirect === '', { inheritedDirectEnv: hasDirect ?? null });
  results.identity.cli = { versionLine: ver.stdout ?? undefined, launcher: 'sentry cli -> node apps/cli/dist/index.js', entrySha: sha(readFileSync(join(B, 'apps/cli/dist/index.js'))).slice(0, 16), contractVersion: cap.json?.data?.cliContractVersion, ipcProtocolVersion: cap.json?.data?.ipcProtocolVersion, productVersion: cap.json?.data?.productVersion };

  // ===== 2. import A1 -> R1 =====
  const add = await cli(['project', 'add', A]);
  rec('2.import-A1', ok(add) && /^rev_/.test(add.json.data.revisionId) && add.brokerCommands.includes('projects:add'), { brokerCommands: add.brokerCommands });
  rec('3.import-went-through-broker', add.brokerRequests >= 1 && add.brokerCommands.includes('projects:add'), { brokerRequests: add.brokerRequests });
  const P1 = add.json.data.projectId, R1 = add.json.data.revisionId;
  const revs1 = await cli(['project', 'revisions', P1]);
  rec('2.revisions-after-import', ok(revs1) && revs1.json.data.revisions.length === 1 && revs1.json.data.currentRevisionId === R1, { count: revs1.json?.data?.revisions?.length });
  const R1hash = revs1.json.data.revisions[0].contentHash;

  // ===== 3. update A2 -> R2 =====
  w(join(A, 'src', 'a.txt'), 'a-v2'); rmSync(join(A, 'src', 'b.txt')); w(join(A, 'src', 'c.txt'), 'c-v2');
  await sleep(1500); // let the read-only virtiofs mount settle
  const upd = await cli(['project', 'update', P1]);
  rec('3.update-A2', ok(upd) && upd.json.data.revisionId !== R1, { newRevision: upd.json?.data?.revisionId !== R1 });
  const R2 = upd.json.data.revisionId;
  const revs2 = await cli(['project', 'revisions', P1]);
  const ids2 = revs2.json.data.revisions.map((r) => r.revisionId);
  const R2hash = revs2.json.data.revisions.find((r) => r.revisionId === R2)?.contentHash;
  rec('4.R1-retained-R2-current', ids2.length === 2 && ids2.includes(R1) && revs2.json.data.currentRevisionId === R2 && revs2.json.data.revisions.find((r) => r.revisionId === R1).contentHash === R1hash && R2hash !== R1hash, { count: ids2.length });
  const pidDir = `${GUEST_DATA}/projects/${P1}/revisions`;
  const g1 = sh(`cat ${pidDir}/${R1}/src/a.txt; echo; test -e ${pidDir}/${R1}/src/b.txt && echo b-present || echo b-absent`).split('\n');
  const g2 = sh(`cat ${pidDir}/${R2}/src/a.txt; echo; test -e ${pidDir}/${R2}/src/b.txt && echo b-present || echo b-absent`).split('\n');
  rec('4.retained-bytes-on-guest', g1[0] === 'a-v1' && g1[1] === 'b-present' && g2[0] === 'a-v2' && g2[1] === 'b-absent', { r1: g1.slice(0, 2), r2: g2.slice(0, 2) });

  // ===== 5. targeted run on R2 with changed paths (derived by Nexus, not by Sentry) =====
  const tg = await cli(['run', 'start', P1, '--mode', 'targeted', '--paths', 'src/a.txt,src/c.txt', '--revision', R2, '--agents', 'opencode', '--wait', '--instructions', 'E2E-SCENARIO:success nonce-t1']);
  rec('5.targeted-run-R2', ok(tg) && tg.json.data.status === 'completed', { status: tg.json?.data?.status, code: tg.code });
  const T1 = tg.json.data.runId;
  // ===== 6. full QA on R1 and R2 independently =====
  const f1 = await cli(['run', 'start', P1, '--mode', 'full', '--revision', R1, '--agents', 'opencode', '--wait', '--instructions', 'E2E-SCENARIO:success nonce-f1']);
  const f2 = await cli(['run', 'start', P1, '--mode', 'full', '--revision', R2, '--agents', 'opencode', '--wait', '--instructions', 'E2E-SCENARIO:success nonce-f2']);
  rec('6.full-R1-and-R2', ok(f1) && ok(f2) && f1.json.data.status === 'completed' && f2.json.data.status === 'completed', { r1: f1.json?.data?.status, r2: f2.json?.data?.status });
  const F1 = f1.json.data.runId, F2 = f2.json.data.runId;
  const revsAfterRuns = await cli(['project', 'revisions', P1]);
  rec('6.runs-created-no-revision-and-current-unchanged', revsAfterRuns.json.data.revisions.length === 2 && revsAfterRuns.json.data.currentRevisionId === R2, { count: revsAfterRuns.json.data.revisions.length });

  // ===== 7. canonical run result: revision + snapshot identity =====
  const resT = await cli(['run', 'result', T1]);
  const resF1 = await cli(['run', 'result', F1]);
  const resF2 = await cli(['run', 'result', F2]);
  const v = (r, rev) => ok(r) && r.json.data.result.projectRevision.id === rev && r.json.data.result.projectSnapshot.projectRevisionId === rev && r.json.data.result.qaRun.id === r.json.data.runId;
  const rt1 = resT.json.data.result;
  rec('7.result-identity', v(resT, R2) && v(resF1, R1) && v(resF2, R2), { targetedRev: 'R2', fullR1: 'R1', fullR2: 'R2' });
  rec('7.result-hash-matches-revision-list', resF1.json.data.result.projectRevision.contentHash === R1hash && resF2.json.data.result.projectRevision.contentHash === R2hash, {});
  rec('7.targeted-spec-bound-to-snapshot', rt1.targetSpecs.length === 1 && rt1.targetSpecs[0].snapshotId === rt1.projectSnapshot.id && JSON.stringify([...rt1.targetSpecs[0].includePaths].sort()) === JSON.stringify(['src/a.txt', 'src/c.txt']), { includePaths: rt1.targetSpecs[0]?.includePaths });
  rec('7.snapshot-differs-R1-vs-R2', resF1.json.data.result.projectSnapshot.contentHash !== resF2.json.data.result.projectSnapshot.contentHash, {});
  const adapters = [...new Set(resF2.json.data.result.agentRuns.map((a) => a.runtimeIdentity?.adapterId ?? a.runtime?.adapterId))];
  results.fakeMarkers = { exportKind: resF2.json.data.result.exportKind, executionKind: resF2.json.data.result.qaRun.executionKind, adapterIds: adapters, resultBytes: JSON.stringify(resF2.json.data.result).length };
  rec('7.fake-agent-is-detectable', results.fakeMarkers.exportKind === 'sentry.agent-run' && JSON.stringify(adapters).includes('fake'), results.fakeMarkers);
  const stT = await cli(['run', 'status', T1]);
  rec('7.run-status-has-no-revision-field', !JSON.stringify(stT.json.data).includes('revision') && !JSON.stringify(stT.json.data).includes('snapshot'), {});

  // ===== 8. update rejected during an active run; 9. cancellation releases the lock =====
  const hold = await cli(['run', 'start', P1, '--mode', 'full', '--revision', R2, '--agents', 'opencode', '--timeout-ms', '120000', '--instructions', 'E2E-SCENARIO:hold nonce-hold']);
  rec('8.async-start-returns-identity', ok(hold) && /^run_/.test(hold.json.data.runId) && hold.json.data.status === 'agents_running', { status: hold.json?.data?.status });
  const H = hold.json.data.runId;
  const updBusy = await cli(['project', 'update', P1]);
  rec('8.update-rejected-during-run', !ok(updBusy) && errCode(updBusy) === 'ACTIVE_RUN_EXISTS' && updBusy.code === 4 && updBusy.json.error.retryable === true, { code: updBusy.code, error: errCode(updBusy) });
  const revsBusy = await cli(['project', 'revisions', P1]);
  rec('8.no-revision-created-during-run', revsBusy.json.data.revisions.length === 2, {});
  const startBusy = await cli(['run', 'start', P1, '--mode', 'full', '--agents', 'opencode', '--instructions', 'E2E-SCENARIO:success nonce-second']);
  rec('8.second-run-rejected', !ok(startBusy) && errCode(startBusy) === 'ACTIVE_RUN_EXISTS', { error: errCode(startBusy) });
  const cancel = await cli(['run', 'cancel', H]);
  rec('9.cancel-is-asynchronous', ok(cancel) && ['cancellation_requested', 'cancelled'].includes(cancel.json.data.status), { status: cancel.json?.data?.status });
  let terminal;
  for (let i = 0; i < 60; i += 1) { terminal = await cli(['run', 'status', H]); if (['cancelled', 'failed', 'completed', 'partial'].includes(terminal.json?.data?.status)) break; await sleep(500); }
  rec('9.run-terminal-cancelled', terminal.json.data.status === 'cancelled', { status: terminal.json?.data?.status });
  const updFree = await cli(['project', 'update', P1]);
  rec('9.lock-released-update-works', ok(updFree), {});
  const R3 = updFree.json.data.revisionId; // content unchanged since R2? -> identical content
  const revs3 = await cli(['project', 'revisions', P1]);
  const R3hash = revs3.json.data.revisions.find((r) => r.revisionId === R3)?.contentHash;
  rec('10.identical-update-new-revision-same-hash', R3 !== R2 && R3hash === R2hash && revs3.json.data.revisions.length === 3, { sameHashAsR2: R3hash === R2hash, count: revs3.json.data.revisions.length });

  // ===== 11. rejected invalid / deleted / stale targets =====
  const failDetail = async (r) => {
    const runId = r.json?.data?.runId;
    if (runId === undefined) return { runId: null };
    const show = await cli(['run', 'show', runId]);
    const st = await cli(['run', 'status', runId]);
    return { status: st.json?.data?.status, summary: JSON.stringify(show.json?.data?.run?.summary ?? null).slice(0, 220), agents: st.json?.data?.agents };
  };
  const target = (paths, rev, tag) => cli(['run', 'start', P1, '--mode', 'targeted', '--paths', paths, ...(rev ? ['--revision', rev] : []), '--agents', 'opencode', '--wait', '--instructions', 'E2E-SCENARIO:success ' + tag]);
  const deletedNoWait = await cli(['run', 'start', P1, '--mode', 'targeted', '--paths', 'src/b.txt', '--revision', R3, '--agents', 'opencode', '--instructions', 'E2E-SCENARIO:success nonce-del-nowait']);
  rec('11.NOWAIT-invalid-path-start-looks-successful', ok(deletedNoWait) && deletedNoWait.code === 0 && deletedNoWait.json.data.status === 'agents_running', { exit: deletedNoWait.code, status: deletedNoWait.json?.data?.status });
  let nowaitFinal;
  for (let i = 0; i < 40; i += 1) { nowaitFinal = await cli(['run', 'status', deletedNoWait.json.data.runId]); if (nowaitFinal.json?.data?.status === 'failed') break; await sleep(300); }
  rec('11.NOWAIT-invalid-path-fails-asynchronously', nowaitFinal.json.data.status === 'failed', { finalStatus: nowaitFinal.json?.data?.status });
  const deleted = await target('src/b.txt', R3, 'nonce-del');
  const dd = await failDetail(deleted);
  rec('11.deleted-path-WAIT-terminal-failed', ok(deleted) && deleted.json.data.status === 'failed', { exit: deleted.code, status: deleted.json?.data?.status, detail: dd });
  results.invalidTargetFailure = dd;
  const failedResult = await cli(['run', 'result', deleted.json.data.runId]);
  const failedText = JSON.stringify(failedResult.json?.data?.result ?? {});
  const found = ['INVALID_TARGET', 'frozen snapshot', 'not found'].filter((needle) => failedText.includes(needle));
  const failedRun = failedResult.json?.data?.result;
  results.failedRunDiagnostics = { resultExit: failedResult.code, reasonStringsPresentInCanonicalResult: found, activities: failedRun?.runActivities?.length, harnessEvents: failedRun?.harnessEvents?.length, agentRuns: failedRun?.agentRuns?.length, targetSpecs: failedRun?.targetSpecs?.length, qaRunKeys: Object.keys(failedRun?.qaRun ?? {}), summary: failedRun?.qaRun?.summary ?? null, status: failedRun?.qaRun?.status };
  rec('11.failed-target-reason-visibility-recorded', failedResult.code !== undefined, results.failedRunDiagnostics);
  const deletedOnR1 = await target('src/b.txt', R1, 'nonce-delr1');
  rec('11.same-path-accepted-on-older-revision', ok(deletedOnR1) && deletedOnR1.json.data.status === 'completed', { status: deletedOnR1.json?.data?.status });
  const travResults = [];
  for (const p of ['../x', '/etc/passwd', 'src/../../x', 'node_modules']) travResults.push({ p: p === '../x' ? 'dotdot' : p === '/etc/passwd' ? 'absolute' : p === 'node_modules' ? 'excluded-dir' : 'embedded-dotdot', r: await target(p, R3, 'nonce-trav') });
  const travSummary = travResults.map((t) => ({ kind: t.p, exit: t.r.code, status: t.r.json?.data?.status ?? null, error: t.r.json?.error?.code ?? null }));
  rec('11.traversal-absolute-excluded-never-complete', travResults.every((t) => t.r.json?.data?.status !== 'completed'), travSummary);
  results.invalidTargetMatrix = travSummary;
  const stale = await cli(['run', 'start', P1, '--mode', 'full', '--revision', 'rev_11111111111111111111111111', '--agents', 'opencode', '--wait', '--instructions', 'E2E-SCENARIO:success nonce-stale']);
  rec('11.unknown-revision-rejected', !ok(stale) && stale.code === 2, { code: stale.code, error: errCode(stale) });
  const malformed = await cli(['run', 'start', P1, '--mode', 'full', '--revision', 'nope', '--agents', 'opencode']);
  rec('11.malformed-revision-rejected', !ok(malformed) && malformed.code === 2, { code: malformed.code });
  const noscope = await cli(['run', 'start', P1, '--mode', 'targeted', '--agents', 'opencode']);
  const fullscope = await cli(['run', 'start', P1, '--mode', 'full', '--paths', 'src/a.txt', '--agents', 'opencode']);
  rec('11.scope-mode-mismatch-rejected', !ok(noscope) && noscope.code === 2 && !ok(fullscope) && fullscope.code === 2, {});
  const runsAfterBad = await cli(['run', 'list', P1]);
  const failedRows = runsAfterBad.json.data.runs.filter((r) => r.status === 'failed').length;
  rec('11.rejected-engine-validation-leaves-failed-row', failedRows >= 1, { failedRows });
  const stateAfterBad = await cli(['project', 'show', P1]);
  rec('11.lock-free-after-rejections', ok(stateAfterBad), { state: stateAfterBad.json?.data?.project?.state ?? stateAfterBad.json?.data?.state });

  // ===== 12. async start identity + reconciliation after a simulated transport failure =====
  const nonce = 'nonce-' + stamp + '-drop';
  const runsBefore = (await cli(['run', 'list', P1])).json.data.runs.map((r) => r.runId);
  dropClients.add('nova-e2e-drop');
  const dropped = await cli(['run', 'start', P1, '--mode', 'full', '--revision', R3, '--agents', 'opencode', '--timeout-ms', '120000', '--instructions', 'E2E-SCENARIO:hold ' + nonce], { name: 'nova-e2e-drop' });
  dropClients.delete('nova-e2e-drop');
  rec('12.transport-cut-yields-no-run-id', !ok(dropped) && dropped.json?.data?.runId === undefined && dropped.brokerCommands.includes('runs:start'), { code: dropped.code, error: errCode(dropped), brokerSawStart: dropped.brokerCommands.includes('runs:start') });
  const runsAfter = (await cli(['run', 'list', P1])).json.data.runs;
  const fresh = runsAfter.filter((r) => !runsBefore.includes(r.runId));
  let matched = [];
  for (const r of fresh) {
    const sh2 = await cli(['run', 'show', r.runId]);
    if (JSON.stringify(sh2.json?.data?.run?.configuration?.instructions ?? '').includes(nonce)) matched.push(r.runId);
  }
  rec('12.reconcile-by-nonce-finds-exactly-one-run', matched.length === 1 && fresh.length === 1, { newRuns: fresh.length, matched: matched.length });
  const dupGuard = await cli(['run', 'start', P1, '--mode', 'full', '--agents', 'opencode', '--instructions', 'E2E-SCENARIO:hold ' + nonce + '-retry']);
  rec('12.blind-retry-blocked-by-active-run-lock', !ok(dupGuard) && errCode(dupGuard) === 'ACTIVE_RUN_EXISTS', { error: errCode(dupGuard) });
  const cancel2 = await cli(['run', 'cancel', matched[0]]);
  for (let i = 0; i < 60; i += 1) { const s = await cli(['run', 'status', matched[0]]); if (s.json?.data?.status === 'cancelled') break; await sleep(500); }
  rec('12.cleanup-cancel', ok(cancel2), {});

  // ===== 13. interrupted project update after the durable commit =====
  w(join(A, 'src', 'a.txt'), 'a-v3'); await sleep(1500);
  const before13 = (await cli(['project', 'revisions', P1])).json.data.revisions.map((r) => r.revisionId);
  sh(`printf after_database_committed > ${GUEST_CTRL}/fault`);
  const faulted = await cli(['project', 'update', P1]);
  const after13 = (await cli(['project', 'revisions', P1])).json.data;
  const added = after13.revisions.map((r) => r.revisionId).filter((id) => !before13.includes(id));
  rec('13.update-reports-error-but-revision-committed', !ok(faulted) && added.length === 1 && after13.currentRevisionId === added[0], { error: errCode(faulted), exit: faulted.code, newRevisions: added.length });
  rec('13.set-difference-reconciliation-unambiguous', added.length === 1, { newRevisions: added.length });
  const state13 = await cli(['project', 'update', P1]);
  rec('13.project-usable-after-fault', ok(state13), {});
  const R5 = state13.json.data.revisionId; // identical content update after fault
  const ctrlLeft = sh(`ls ${GUEST_CTRL}`).trim();
  rec('13.fault-was-one-shot', ctrlLeft === '', { leftover: ctrlLeft });

  // ===== 14. cross-project isolation =====
  const addB = await cli(['project', 'add', BB]);
  const P2 = addB.json.data.projectId, RB1 = addB.json.data.revisionId;
  const rb = await cli(['run', 'start', P2, '--mode', 'full', '--agents', 'opencode', '--wait', '--instructions', 'E2E-SCENARIO:success nonce-b1']);
  const crossRev = await cli(['run', 'start', P2, '--mode', 'full', '--revision', R1, '--agents', 'opencode', '--instructions', 'E2E-SCENARIO:success nonce-cross']);
  rec('14.foreign-revision-rejected', !ok(crossRev) && crossRev.code === 2, { code: crossRev.code });
  const revP1 = (await cli(['project', 'revisions', P1])).json.data;
  const revP2 = (await cli(['project', 'revisions', P2])).json.data;
  const runIdsP1 = new Set(revP1.revisions.flatMap((r) => r.runIds));
  const runIdsP2 = new Set(revP2.revisions.flatMap((r) => r.runIds));
  const disjoint = [...runIdsP1].every((id) => !runIdsP2.has(id)) && revP2.revisions.length === 1 && revP2.revisions[0].revisionId === RB1 && runIdsP2.has(rb.json.data.runId);
  rec('14.runs-and-revisions-do-not-cross-projects', disjoint, { p1Runs: runIdsP1.size, p2Runs: runIdsP2.size, p2Revisions: revP2.revisions.length });
  const runListP1 = (await cli(['run', 'list', P1])).json.data.runs.map((r) => r.runId);
  rec('14.run-list-scoped-to-project', !runListP1.includes(rb.json.data.runId), {});
  const findingOfP1 = (await cli(['run', 'show', F2])).json.data.findings[0]?.id;
  const crossRetest = await cli(['run', 'start', P2, '--retest', `${F2}:${findingOfP1}`, '--wait']);
  rec('14.cross-project-retest-rejected', !ok(crossRetest) && crossRetest.code === 2, { code: crossRetest.code });

  // ===== retest restrictions (CLI parser) + retest on current revision =====
  const rtBad = await Promise.all([
    cli(['run', 'start', P1, '--retest', `${F2}:${findingOfP1}`, '--depth', 'fast']),
    cli(['run', 'start', P1, '--retest', `${F2}:${findingOfP1}`, '--revision', R3]),
    cli(['run', 'start', P1, '--retest', `${F2}:${findingOfP1}`, '--paths', 'src/a.txt']),
    cli(['run', 'start', P1, '--retest', `${F2}:${findingOfP1}`, '--instructions', 'x']),
  ]);
  rec('R.retest-combinations-rejected-by-cli', rtBad.every((r) => !ok(r) && r.code === 2) && rtBad.every((r) => r.brokerRequests === 0), { codes: rtBad.map((r) => r.code), brokerRequests: rtBad.map((r) => r.brokerRequests) });
  const retestOk = await cli(['run', 'start', P1, '--retest', `${F2}:${findingOfP1}`, '--wait']);
  rec('R.retest-runs-on-current-revision', ok(retestOk) && retestOk.json.data.status === 'completed', { status: retestOk.json?.data?.status });
  const retestRes = await cli(['run', 'result', retestOk.json.data.runId]);
  const curNow = (await cli(['project', 'revisions', P1])).json.data.currentRevisionId;
  rec('R.retest-result-revision-is-current', retestRes.json.data.result.projectRevision.id === curNow, { isCurrent: retestRes.json.data.result.projectRevision.id === curNow });

  // ===== identity record =====
  const operatorAfter = operatorSnapshot();
  results.operatorAfter = operatorAfter;
  rec('isolation.operator-state-unchanged', operatorBefore !== undefined && operatorAfter !== undefined && operatorBefore.digest === operatorAfter.digest && operatorBefore.count === operatorAfter.count, { before: operatorBefore, after: operatorAfter });
  results.brokerCommandCounts = brokerLog.reduce((m, e) => ((m[e.command] = (m[e.command] ?? 0) + 1), m), {});
} catch (e) {
  rec('harness.error', false, { message: String(e && e.stack ? e.stack : e).slice(0, 800) });
} finally {
  try { await server.stop(); } catch {}
  try { await client.stop(); } catch {}
  try { sh(`case "${GUEST_DIR}" in /tmp/sentry-e2e-*) rm -rf "${GUEST_DIR}";; esac`); results.guestCleanedUp = true; } catch (e) { results.guestCleanedUp = String(e.message); }
  try { rmSync(FIX, { recursive: true, force: true }); rmSync(D, { recursive: true, force: true }); results.hostCleanedUp = true; } catch (e) { results.hostCleanedUp = String(e.message); }
  results.passed = results.checks.filter((c) => c.ok).length;
  results.failed = results.checks.filter((c) => !c.ok).length;
  writeFileSync(join(OUT, 'e2e-results.json'), JSON.stringify(mask(results), null, 1));
  console.log(`\nPASSED ${results.passed} FAILED ${results.failed}`);
  process.exit(results.failed === 0 ? 0 : 1);
}
