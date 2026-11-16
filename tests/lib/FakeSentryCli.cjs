'use strict'

/**
 * FakeSentryCli — a DETERMINISTIC stand-in for `sentry cli … --json` used by the Nexus ↔ Sentry unit and recovery tests.
 *
 * It is a real executable (a `sentry` launcher script that runs this file), spawned through the same argv-array path as the real CLI,
 * with its whole state in one JSON file so a "Sentry restart" or a "Nexus crash" is just another process invocation. It models the
 * behaviours the two Sentry audits and the disposable end-to-end run established — NOT real agent output:
 *   - one new revision per import/update (an identical update too, same contentHash), `project revisions` as the audited shape;
 *   - run start is ASYNCHRONOUS: the run row exists before target paths are validated, an invalid path ends the run `failed` with zero
 *     agent runs and no reason; unknown/malformed revisions are refused synchronously (exit 2);
 *   - one active run per project (ACTIVE_RUN_EXISTS exit 4), a project update during a run is refused (exit 4), cancel is asynchronous;
 *   - canonical `run result` in the audited shape; `exportKind` is `sentry.agent-run` even for fake agents (only `runtimeIdentity.adapterId`
 *     tells them apart);
 *   - one-shot faults (lost response, update committed but reported as an error, desktop down, export too large, wrong snapshot, …).
 * Every number is derived from the state; nothing is random, so a test is repeatable.
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const childProcess = require('node:child_process')

const NX = path.resolve(__dirname, '..', '..', 'config', 'nexus')
const Scope = require(path.join(NX, 'sentry-scope.cjs'))

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
function ulid(prefix, n) { let s = ''; let h = sha256(prefix + ':' + n); for (let i = 0; i < 26; i += 1) { s += ALPHABET[parseInt(h.slice(i * 2, i * 2 + 2), 16) % 32] } return prefix + '_' + s }
const out = (obj, code = 0) => { process.stdout.write(JSON.stringify(obj) + '\n'); process.exit(code) }
const okEnv = (command, data) => out({ schemaVersion: 1, command, ok: true, data }, 0)
const errEnv = (command, code, message, exit, retryable = false) => out({ schemaVersion: 1, command, ok: false, error: { code, message, retryable } }, exit)

const DEFAULT_STATE = () => ({
  v: 1, counter: 0, clock: 1700000000, productVersion: '2.0.1', cliContractVersion: 1, ipcProtocolVersion: 1,
  // the shape of the real `capabilities` document (audit evidence): asyncRunStart / runResultExport are top-level fields, not `features`
  features: { projectLifecycle: true, runInspection: true, fakeRunSimulation: true, realAgentExecution: true, runCancellation: true, targetedExecution: true, retest: true, findingsByRevision: true, runDepth: true, settings: true, projectProfile: true, toolchains: true },
  topLevel: { asyncRunStart: true, runResultExport: true },
  runtimeIncludeAll: 'unset', hashVersion: 2, adapterId: 'fake-harness', resultBytesPad: 0,
  faults: {}, projects: {}, calls: [],
})
function loadState(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return DEFAULT_STATE() } }
function saveState(file, s) { const t = file + '.' + process.pid + '.tmp'; fs.writeFileSync(t, JSON.stringify(s)); fs.renameSync(t, file) }
function lock(file) { const d = file + '.lock'; for (let i = 0; i < 2000; i += 1) { try { fs.mkdirSync(d); return () => { try { fs.rmdirSync(d) } catch { /* gone */ } } } catch { childProcess.spawnSync('sleep', ['0.005']) } } throw new Error('state lock timeout') }

function walkDir(root) {
  const files = new Map()
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name
      const st = fs.lstatSync(path.join(root, r))
      if (st.isDirectory()) walk(r)
      else if (st.isSymbolicLink()) { const t = fs.readlinkSync(path.join(root, r)); files.set(r, { type: 'symlink', blob: sha256(Buffer.from(t)), size: 0, mode: '120000', target: t }) }
      else files.set(r, { type: 'file', blob: sha256(fs.readFileSync(path.join(root, r))), size: st.size, mode: '100644' })
    }
  }
  walk('')
  return { files }
}

function importDir(dir) {
  const imported = Scope.importedTree(walkDir(dir))
  return { hash: Scope.expectedContentHash(imported), files: [...imported.files.keys()].sort(), dirs: [...imported.dirs].sort(), counts: { fileCount: imported.files.size, directoryCount: imported.dirs.size } }
}

const tick = (s) => { s.clock += 1; return new Date(s.clock * 1000).toISOString() }
const nid = (s, prefix) => { s.counter += 1; return ulid(prefix, s.counter) }
const consume = (s, name) => { if (s.faults[name]) { const f = s.faults[name]; if (f === true || f.times === undefined) delete s.faults[name]; else { f.times -= 1; if (f.times <= 0) delete s.faults[name] } return f === true ? {} : f } return null }

function scenarioOf(instructions) { const m = /E2E-SCENARIO:([a-z-]+)/.exec(instructions || ''); return m ? m[1] : 'success' }
const TERMINAL = ['completed', 'partial', 'failed', 'cancelled']

/** Advance a run one observation step (called on every status/list/show/result read): deterministic, scenario driven. */
function advance(s, run) {
  if (TERMINAL.includes(run.status)) return
  const sc = run.scenario
  if (run.status === 'cancellation_requested') { run.status = 'cancelled'; run.agents = run.agents.map((a) => ({ ...a, status: a.status === 'completed' ? 'completed' : 'cancelled' })); return }
  run.polls += 1
  if (run.invalidPaths) { run.status = 'failed'; run.agents = []; return }
  if (sc === 'hold') return
  if (run.polls < 2) return
  if (sc === 'failed') { run.status = 'failed'; run.agents = run.agents.map((a) => ({ ...a, status: 'failed', failure: { code: 'AGENT_ERROR', retryable: false } })); return }
  if (sc === 'partial') { run.status = 'partial'; run.agents = run.agents.map((a, i) => (i === 0 ? { ...a, status: 'completed' } : { ...a, status: 'failed', failure: { code: 'AGENT_TIMEOUT', retryable: true } })); return }
  run.status = 'completed'; run.agents = run.agents.map((a) => ({ ...a, status: 'completed' }))
}

function projectView(p) { return { projectId: p.id, name: p.name, state: p.state, currentRevisionId: p.currentRevisionId, sourcePath: p.sourcePath, updatedAt: p.updatedAt, runCount: Object.keys(p.runs).length } }
function activeRun(p) { return Object.values(p.runs).find((r) => !TERMINAL.includes(r.status)) }

function parse(args) {
  const out = { pos: [], opt: {} }
  for (let i = 0; i < args.length; i += 1) { const a = args[i]; if (a.startsWith('--')) { const next = args[i + 1]; if (next === undefined || next.startsWith('--')) out.opt[a] = true; else { out.opt[a] = next; i += 1 } } else out.pos.push(a) }
  return out
}

function main(argv) {
  const stateFile = argv[0]
  const rest = argv.slice(1)
  if (rest[0] !== 'cli') { process.stderr.write('Use ./sentry help for the macOS source launcher.\n'); process.exit(2) }
  const args = rest.slice(1).filter((a) => a !== '--json')
  const release = lock(stateFile)
  const s = loadState(stateFile)
  const done = (fn) => { try { fn() } finally { release() } }
  s.calls.push(args.slice(0, 3).join(' '))
  const finish = (obj, code) => { saveState(stateFile, s); release(); process.stdout.write(JSON.stringify(obj) + '\n'); process.exit(code) }
  const ok = (command, data, code = 0) => finish({ schemaVersion: 1, command, ok: true, data }, code)
  const err = (command, code, message, exit, retryable = false) => finish({ schemaVersion: 1, command, ok: false, error: { code, message, retryable } }, exit)
  void done; void okEnv; void errEnv; void out

  const down = consume(s, 'desktopDown')
  if (down) return err('unknown', 'SENTRY_DESKTOP_NOT_RUNNING', 'Sentry Desktop is not running. Start it with: sentry open', 1)
  const cmd = args[0]; const sub = args[1]
  const p0 = parse(args.slice(2))

  if (cmd === 'capabilities') {
    const data = { cliContractVersion: s.cliContractVersion, features: { ...s.features }, agentStacks: [], runResultExport: s.topLevel.runResultExport !== false, asyncRunStart: s.topLevel.asyncRunStart !== false, ipcProtocolVersion: s.ipcProtocolVersion, ...(s.productVersion ? { productVersion: s.productVersion } : {}), productionCommands: { runSimulation: false, realRunExecution: true, runResult: true, runExport: true } }
    return ok('capabilities', data)
  }
  if (cmd === 'agent' && sub === 'list') return ok('agent.list', { agents: ['opencode', 'deepseek', 'glm', 'chatgpt'].map((id) => ({ id, displayName: id, harness: id, available: true, configured: !s.faults.agentsUnconfigured, binaryAvailable: true, runtimeVerified: false, status: 'configured', modelEnvironmentVariable: 'X' })) })
  if (cmd === 'project' && sub === 'list') return ok('project.list', { projects: Object.values(s.projects).map(projectView) })

  if (cmd === 'project' && sub === 'add') {
    const dir = p0.pos[0]
    if (!dir || !path.isAbsolute(dir)) return err('project.add', 'INVALID_ARGUMENT', 'Project source must be an absolute path', 2)
    if (!fs.existsSync(dir)) return err('project.add', 'PROJECT_SOURCE_NOT_FOUND', 'Project source is not readable', 3)
    const existing = consume(s, 'addReturnsExisting')
    if (existing && existing.projectId && s.projects[existing.projectId]) { const ep = s.projects[existing.projectId]; return ok('project.add', { projectId: ep.id, revisionId: ep.currentRevisionId, contextSnapshotId: 'ctx_x' }) }
    const f = consume(s, 'addCommittedThenError')
    const imp = importDir(dir)
    const id = nid(s, 'proj'); const rid = nid(s, 'rev')
    const p = { id, name: path.basename(dir), state: 'ready', currentRevisionId: rid, sourcePath: dir, updatedAt: tick(s), revisions: [], runs: {} }
    p.revisions.push({ revisionId: rid, importedAt: tick(s), contentHash: imp.hash, files: imp.files, dirs: imp.dirs, counts: imp.counts, sourcePath: dir })
    s.projects[id] = p
    if (f) return err('project.add', 'INTERNAL_ERROR', 'Sentry could not complete the command.', 1)
    return ok('project.add', { projectId: id, revisionId: rid, contextSnapshotId: 'ctx_' + rid.slice(4) })
  }
  if (cmd === 'project' && ['show', 'update', 'revisions', 'delete', 'findings'].includes(sub)) {
    const p = s.projects[p0.pos[0]]
    if (!p) return err('project.' + sub, 'PROJECT_NOT_FOUND', 'Project not found', 3)
    if (sub === 'show') return ok('project.show', { project: projectView(p), revision: p.revisions.find((r) => r.revisionId === p.currentRevisionId) && { id: p.currentRevisionId } })
    if (sub === 'revisions') return ok('project.revisions', { projectId: p.id, currentRevisionId: p.currentRevisionId, revisions: p.revisions.map((r) => ({ revisionId: r.revisionId, importedAt: r.importedAt, contentHash: r.contentHash, current: r.revisionId === p.currentRevisionId, runIds: Object.values(p.runs).filter((x) => x.revisionId === r.revisionId).map((x) => x.id) })) })
    if (sub === 'update') {
      const dir = p0.pos[1] || p.sourcePath
      if (activeRun(p)) { Object.values(p.runs).forEach((r) => advance(s, r)); if (activeRun(p)) return err('project.update', 'ACTIVE_RUN_EXISTS', 'Project already has active run ' + activeRun(p).id, 4, true) }
      if (!fs.existsSync(dir)) return err('project.update', 'PROJECT_SOURCE_NOT_FOUND', 'Project source is not readable', 3)
      if (consume(s, 'updateNotCommittedError')) return err('project.update', 'INTERNAL_ERROR', 'Sentry could not complete the command.', 1)
      if (consume(s, 'updateStuckUpdating')) { p.state = 'updating'; return err('project.update', 'INTERNAL_ERROR', 'Sentry could not complete the command.', 1) }
      const imp = importDir(dir)
      const rid = nid(s, 'rev')
      p.revisions.push({ revisionId: rid, importedAt: tick(s), contentHash: s.faults.forceHash || imp.hash, files: imp.files, dirs: imp.dirs, counts: imp.counts, sourcePath: dir })
      p.currentRevisionId = rid; p.sourcePath = dir; p.updatedAt = tick(s)
      if (consume(s, 'updateCommittedThenError')) return err('project.update', 'INTERNAL_ERROR', 'Sentry could not complete the command.', 1)
      if (consume(s, 'updateCommittedThenTwoRevisions')) { const r2 = nid(s, 'rev'); p.revisions.push({ ...p.revisions[p.revisions.length - 1], revisionId: r2, importedAt: tick(s) }); p.currentRevisionId = r2; return err('project.update', 'INTERNAL_ERROR', 'Sentry could not complete the command.', 1) }
      return ok('project.update', { projectId: p.id, revisionId: rid, contextSnapshotId: 'ctx_' + rid.slice(4) })
    }
    return err('project.' + sub, 'CLI_COMMAND_FORBIDDEN', 'not part of the fake', 2)
  }

  if (cmd === 'run' && sub === 'start') {
    const pid = p0.pos[0]; const p = s.projects[pid]
    if (!p) return err('run.start', 'PROJECT_NOT_FOUND', 'Project not found', 3)
    const o = p0.opt
    const mode = o['--mode']; const revisionId = o['--revision'] || p.currentRevisionId
    if (!/^rev_[0-9A-HJKMNP-TV-Z]{26}$/.test(revisionId)) return err('run.start', 'INVALID_ARGUMENT', '--revision must be a revision id (rev_...)', 2)
    const rev = p.revisions.find((r) => r.revisionId === revisionId)
    if (!rev) return err('run.start', 'INVALID_ARGUMENT', 'Revision ' + revisionId + ' is not part of this project', 2)
    if (mode === 'targeted' && !o['--paths']) return err('run.start', 'INVALID_ARGUMENT', 'Targeted QA requires --paths', 2)
    if (mode === 'full' && o['--paths']) return err('run.start', 'INVALID_ARGUMENT', 'Full QA takes no --paths', 2)
    if (o['--retest']) return err('run.start', 'INVALID_ARGUMENT', 'the fake does not model retest', 2)
    Object.values(p.runs).forEach((r) => advance(s, r))
    if (activeRun(p) || p.state !== 'ready') return err('run.start', 'ACTIVE_RUN_EXISTS', 'Project already has active run', 4, true)
    if (consume(s, 'providerNotReady')) return err('run.start', 'PROVIDER_NOT_READY', 'Cannot start QA - provider not ready', 6)
    const lostNoRow = consume(s, 'startNotCreatedError')
    if (lostNoRow) return err('run.start', 'INTERNAL_ERROR', 'Sentry could not complete the command.', 1)
    const agents = String(o['--agents'] || 'opencode').split(',').map((a) => ({ id: 'arun_' + sha256(a + s.counter).slice(0, 26).toUpperCase().replace(/[ILOU]/g, '0'), agentStackId: 'stack_' + a + '_main', status: 'running' }))
    const paths = mode === 'targeted' ? String(o['--paths']).split(',').map((x) => x.trim()).filter(Boolean).map((x) => x.replace(/\/+$/, '')) : []
    const invalidPaths = Boolean(s.faults.forceInvalidPaths) || mode === 'targeted' && paths.some((x) => !(rev.files.includes(x) || rev.dirs.includes(x) || rev.files.some((f) => f.startsWith(x + '/'))))
    const instructions = String(o['--instructions'] || '')
    const id = nid(s, 'run')
    const preamble = mode === 'targeted' ? 'TARGETED QA SCOPE. Focus full-strength QA on: ' + paths.join(', ') + '. ' : ''
    const run = { id, projectId: pid, revisionId, snapshotId: nid(s, 'snap'), mode, depth: o['--depth'] || null, paths, instructions: preamble + instructions, scenario: scenarioOf(instructions), status: 'agents_running', polls: 0, createdAt: tick(s), agents, invalidPaths, runTimeoutMs: Number(o['--timeout-ms'] || 0) }
    if (s.faults.wrongSnapshotRevision) run.wrongSnapshot = consume(s, 'wrongSnapshotRevision')
    if (s.faults.resultTooLarge) run.tooLarge = true
    if (s.faults.resultMalformed) run.malformed = true
    if (s.faults.resultMissing) run.missing = true
    if (s.faults.wrongRevisionInResult) run.wrongRevisionInResult = true
    if (s.faults.mixedAdapters) run.mixed = true
    if (s.faults.resultInstructionsStripped) run.stripNonce = true
    p.runs[id] = run
    if (consume(s, 'startLostResponse')) return err('run.start', 'INTERNAL_ERROR', 'Sentry could not complete the command.', 1)
    if (consume(s, 'startDroppedSilently')) { saveState(stateFile, s); release(); process.exit(1) }
    return ok('run.start', { simulated: false, runId: id, projectId: pid, status: 'agents_running', operationId: 'dop_' + id.slice(4) })
  }
  if (cmd === 'run' && ['list', 'show', 'status', 'result', 'cancel'].includes(sub)) {
    let p; let run
    if (sub === 'list') { p = s.projects[p0.pos[0]]; if (!p) return err('run.list', 'PROJECT_NOT_FOUND', 'Project not found', 3) } else {
      const rid = p0.pos[0]
      for (const proj of Object.values(s.projects)) if (proj.runs[rid]) { p = proj; run = proj.runs[rid] }
      if (!run) return err('run.' + sub, 'RUN_NOT_FOUND', 'Run not found', 3)
    }
    if (sub === 'list') { Object.values(p.runs).forEach((r) => advance(s, r)); return ok('run.list', { runs: Object.values(p.runs).map((r) => ({ runId: r.id, projectId: p.id, mode: r.mode, status: r.status, createdAt: r.createdAt, depth: r.depth || 'full', startedAt: r.createdAt })) }) }
    if (sub === 'cancel') {
      if (TERMINAL.includes(run.status)) return ok('run.cancel', { runId: run.id, status: run.status, cancelledAgents: 0, findings: { total: 0 } })
      run.status = 'cancellation_requested'
      return ok('run.cancel', { runId: run.id, status: 'cancellation_requested', cancelledAgents: run.agents.length, findings: { total: 0 } })
    }
    if (consume(s, 'statusReadError')) return err('run.status', 'INTERNAL_ERROR', 'Sentry could not complete the command.', 1)
    advance(s, run)
    if (sub === 'status') return ok('run.status', { runId: run.id, projectId: p.id, mode: run.mode, status: run.status, createdAt: run.createdAt, startedAt: run.createdAt, depth: run.depth || 'full', agents: { configured: run.agents.length }, findings: { total: 0 }, tokens: {} })
    if (sub === 'show') return ok('run.show', { run: { id: run.id, projectId: p.id, snapshotId: run.snapshotId, status: run.status, mode: run.mode, summary: null, configuration: { instructions: { message: run.instructions }, executionSafeguards: { ...(run.depth ? { depth: run.depth } : {}), runTimeoutMs: run.runTimeoutMs } } }, agentRuns: [], findings: [], evidence: [], exports: [], counts: {} })
    // result
    if (run.missing) return err('run.result', 'RUN_NOT_FOUND', 'Run not found', 3)
    if (!TERMINAL.includes(run.status)) return err('run.result', 'RUN_NOT_COMPLETE', 'The run has not finished', 4, true)
    if (run.tooLarge) return err('run.result', 'EXPORT_TOO_LARGE', 'Canonical export is above the 6000000-byte runtime transport bound', 4)
    if (run.malformed) { process.stdout.write('{"schemaVersion":1,"command":"run.result","ok":true,"data":{"runId":"x","result":'); saveState(stateFile, s); release(); process.exit(0) }
    const rev = p.revisions.find((r) => r.revisionId === (run.wrongRevisionInResult ? p.revisions[0].revisionId : run.revisionId))
    const snapRev = run.wrongSnapshot ? p.revisions.find((r) => r.revisionId !== run.revisionId) || rev : rev
    const adapter = (i) => (run.mixed && i === 1 ? 'opencode' : s.adapterId)
    const agentRuns = run.agents.map((a, i) => ({ id: a.id, qaRunId: run.id, agentStackId: a.agentStackId, taskType: 'qa', status: a.status, usage: s.usage || undefined, runtimeIdentity: s.adapterId === null ? undefined : { modelId: adapter(i) === 'fake-harness' ? 'fake-model' : 'model-x', adapterId: adapter(i), adapterVersion: '0.1.0' }, ...(a.failure ? { failure: a.failure } : {}) }))
    const findings = run.scenario === 'findings' ? agentRuns.map((a, i) => ({ schemaVersion: 1, id: 'find_' + sha256(run.id + i).slice(0, 26).toUpperCase().replace(/[ILOU]/g, '0'), qaRunId: run.id, agentRunId: a.id, sourceAgentStackId: a.agentStackId, category: 'logic', title: 'Possible defect ' + i + ' in /Users/someone/secret/path/file.js', severity: i === 0 ? 'high' : 'low', confidence: 'probable', description: 'x', locations: [{ relativePath: (run.paths[0] || 'src/a.js'), startLine: 3 }], evidenceIds: [] })) : []
    const doc = {
      schemaVersion: 1, exportKind: 'sentry.agent-run',
      qaRun: { schemaVersion: 1, id: run.id, projectId: p.id, snapshotId: run.snapshotId, executionKind: 'production', status: run.status, mode: run.mode, configuration: { agentStackIds: run.agents.map((a) => a.agentStackId), instructions: { message: run.stripNonce ? 'a result without the correlation nonce' : run.instructions }, executionSafeguards: { runTimeoutMs: run.runTimeoutMs, ...(run.depth ? { depth: run.depth } : {}) } }, createdAt: run.createdAt },
      projectRevision: { schemaVersion: 1, id: rev.revisionId, projectId: p.id, sourcePath: rev.sourcePath, importedAt: rev.importedAt, contentHash: rev.contentHash, hashVersion: s.hashVersion === null ? undefined : s.hashVersion, stats: rev.counts },
      projectSnapshot: { schemaVersion: 1, id: run.snapshotId, projectId: p.id, projectRevisionId: snapRev.revisionId, createdAt: run.createdAt, sourceState: {}, manifest: { entryCount: rev.files.length + rev.dirs.length, fileCount: rev.files.length, directoryCount: rev.dirs.length, symlinkCount: 0, totalBytes: 0, artifactId: 'art_x' }, contentHash: snapRev.contentHash },
      projectContextSnapshot: null, agentRuns, investigationPlans: [], emergentHypotheses: [], runActivities: [], harnessEvents: [], findings, evidence: [],
      targetSpecs: run.mode === 'targeted' && !run.invalidPaths ? [{ schemaVersion: 1, qaRunId: run.id, snapshotId: run.snapshotId, includePaths: run.paths, createdAt: run.createdAt }] : [],
      artifacts: [],
    }
    if (s.resultBytesPad > 0) doc.artifacts = [{ pad: 'x'.repeat(s.resultBytesPad) }]
    return ok('run.result', { runId: run.id, format: 'json', result: doc })
  }
  return err(cmd || 'unknown', 'INVALID_ARGUMENT', 'unsupported in the fake: ' + args.join(' '), 2)
}

// ── test-side helpers (library mode) ───────────────────────────────────────────────────────────────────────────────────────────
function install(dir, options = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const stateFile = path.join(dir, 'state.json')
  const state = { ...DEFAULT_STATE(), ...(options.state || {}) }
  saveState(stateFile, state)
  const exe = path.join(dir, 'sentry')
  fs.writeFileSync(exe, '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(__filename) + ' ' + JSON.stringify(stateFile) + ' "$@"\n', { mode: 0o755 })
  return {
    executable: exe, stateFile,
    state: () => loadState(stateFile),
    mutate(fn) { const r = lock(stateFile); try { const s = loadState(stateFile); fn(s); saveState(stateFile, s) } finally { r() } },
    fault(name, value = true) { this.mutate((s) => { s.faults[name] = value }) },
    setState(patch) { this.mutate((s) => Object.assign(s, patch)) },
    calls: () => loadState(stateFile).calls,
    /** Somebody else (the operator in Sentry Desktop) updates the project behind Nexus's back. */
    externalUpdate(projectId, dir) { this.mutate((s) => { const p = s.projects[projectId]; const imp = importDir(dir); const rid = nid(s, 'rev'); p.revisions.push({ revisionId: rid, importedAt: tick(s), contentHash: imp.hash, files: imp.files, dirs: imp.dirs, counts: imp.counts, sourcePath: dir }); p.currentRevisionId = rid }) },
    /** The operator moves Sentry's current-revision pointer to an OLDER, recorded revision (nothing new is created). */
    repointCurrent(projectId, index) { this.mutate((s) => { const p = s.projects[projectId]; p.currentRevisionId = p.revisions[index].revisionId }) },
    /** A revision Nexus never recorded appears in Sentry WITHOUT changing the current-revision pointer. */
    addStrayRevision(projectId) { this.mutate((s) => { const p = s.projects[projectId]; const last = p.revisions[p.revisions.length - 1]; p.revisions.push({ ...last, revisionId: nid(s, 'rev'), importedAt: tick(s) }) }) },
    /** Sentry's runtime restarts: every active run ends failed with interrupted agents. */
    runtimeRestart() { this.mutate((s) => { for (const p of Object.values(s.projects)) for (const r of Object.values(p.runs)) if (!TERMINAL.includes(r.status)) { r.status = 'failed'; r.agents = r.agents.map((a) => ({ ...a, status: 'failed', failure: { code: 'RUNTIME_RESTARTED', retryable: true } })) } }) },
  }
}

module.exports = { install, importDir, walkDir }
if (require.main === module) main(process.argv.slice(2))
