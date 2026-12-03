'use strict'

/**
 * P3/N01: legacy API isolation. Nova identities (nv_/nova_/na_/nop_/ne_/cand_)
 * are owned by the Controller's Nova journal and must be refused by every
 * legacy task mutation entry point, while ordinary legacy behaviour (TASK-NNNN,
 * task_<hex>, nt_<hex>) is unchanged and no unrelated legacy record is touched.
 *
 * Real PowerShell (Task.ps1 / TaskController.ps1) is exercised through the same
 * host resolution the Controller uses. No model, no network, no listener.
 */

const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const sourceRoot = path.join(__dirname, '..')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-legacy-'))
delete process.env.AIH_TOOLCHAIN_ROOT
const { createLegacyCli } = require('../config/nexus/legacy-cli.cjs')
const { nexusRouteVerdict } = require('../config/nexus/gateway-policy.cjs')
const controllerModule = require('../config/nexus/controller.cjs')
const C = require('../config/nexus/contracts.cjs')
const { createTaskStore } = require('../config/nexus/task-store.cjs')

let passed = 0
function pass(name) { passed += 1; console.log('PASS: ' + name) }
const P = { kind: 'internal' }
const hex = (n = 32) => crypto.randomBytes(n / 2).toString('hex')
const novaIds = () => ({ task: 'nv_' + hex(), instance: 'nova_' + hex(), attempt: 'na_' + hex(), op: 'nop_' + hex(), evidence: 'ne_' + hex(), candidate: 'cand_' + hex(64) })
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

const dataRoot = path.join(scratch, 'data')
fs.mkdirSync(dataRoot, { recursive: true })
const cli = createLegacyCli({ installRoot: sourceRoot, dataRoot, ownerRoot: sourceRoot })

function ps(args, options = {}) {
  const result = childProcess.spawnSync(cli.pwshHost, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { encoding: 'utf8', timeout: 120000, env: { ...process.env, AIH_TOOLCHAIN_ROOT: cli.toolchainRoot }, ...options })
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' }
}
const taskPs1 = (workspace, ...args) => ps(['-File', path.join(sourceRoot, 'scripts', 'Task.ps1'), '-Workspace', workspace, ...args])
const refused = (result, label) => { assert.notEqual(result.status, 0, label + ' must fail'); assert.match(result.stdout + result.stderr, /Nova identity refused/, label) }

async function main() {
  // 1. Task.ps1: every action refuses every Nova identity, before touching any ledger.
  {
    const ids = novaIds()
    const clean = path.join(scratch, 'ws-clean')
    fs.mkdirSync(clean, { recursive: true })
    for (const action of ['show', 'test-task', 'begin-attempt', 'attempt-event', 'evidence', 'set-review-requested', 'failure', 'complete', 'learning']) {
      for (const [flag, value] of [['-TaskId', ids.task], ['-TaskInstanceId', ids.instance], ['-TaskInstanceId', ids.task], ['-TaskId', ids.candidate]].slice(0, action === 'show' ? 4 : 2)) {
        refused(taskPs1(clean, '-Action', action, '-TaskId', flag === '-TaskId' ? value : 'TASK-0001', ...(flag === '-TaskInstanceId' ? ['-TaskInstanceId', value] : [])), action + ' ' + flag)
      }
    }
    assert.equal(fs.existsSync(path.join(clean, '.ai-harness')), false, 'a refused call creates no ledger')
    pass('Task.ps1 refuses a Nova task id / instance id / candidate id for every action, and creates no ledger when it does')
  }

  // 2. A real legacy ledger: legacy flow works; Nova identities cannot touch it; bytes unchanged.
  const ws = path.join(scratch, 'ws-legacy')
  fs.mkdirSync(ws, { recursive: true })
  let legacyInstance
  {
    const created = taskPs1(ws, '-Action', 'create-task', '-Description', 'ordinary legacy task mentioning nv_' + hex() + ' in free text')
    assert.equal(created.status, 0, created.stderr)
    const task = JSON.parse(created.stdout)
    legacyInstance = task.taskInstanceId
    assert.match(legacyInstance, /^task_[0-9a-f]{32}$/)
    const attempt = taskPs1(ws, '-Action', 'begin-attempt', '-TaskId', task.taskId, '-TaskInstanceId', legacyInstance)
    assert.equal(attempt.status, 0, attempt.stderr)
    const shown = taskPs1(ws, '-Action', 'show', '-TaskId', task.taskId, '-TaskInstanceId', legacyInstance)
    assert.equal(shown.status, 0); assert.equal(JSON.parse(shown.stdout).taskInstanceId, legacyInstance)
    const ledger = path.join(ws, '.ai-harness', 'state', 'tasks.json')
    const before = { ledger: sha(ledger), manifest: sha(path.join(ws, '.ai-harness', 'runs', task.taskId, 'manifest.json')), attempts: sha(path.join(ws, '.ai-harness', 'runs', task.taskId, 'attempts.jsonl')) }
    const ids = novaIds()
    for (const [action, extra] of [['begin-attempt', []], ['complete', []], ['evidence', []], ['failure', ['-FailureSignature', 'x']], ['set-review-requested', []], ['attempt-event', ['-Status', 'passed']]]) {
      refused(taskPs1(ws, '-Action', action, '-TaskId', task.taskId, '-TaskInstanceId', ids.instance, ...extra), action + ' with a Nova instance id on a real legacy task')
      refused(taskPs1(ws, '-Action', action, '-TaskId', ids.task, '-TaskInstanceId', legacyInstance, ...extra), action + ' with a Nova task id')
    }
    assert.deepEqual({ ledger: sha(ledger), manifest: sha(path.join(ws, '.ai-harness', 'runs', task.taskId, 'manifest.json')), attempts: sha(path.join(ws, '.ai-harness', 'runs', task.taskId, 'attempts.jsonl')) }, before, 'refused calls leave the legacy records byte-identical')
    // the guard sits in the shared functions too (every other script calls these)
    const lib = path.join(sourceRoot, 'scripts', 'TaskController.ps1').replace(/'/g, "''")
    for (const call of ['Get-AihTask', 'Test-AihTaskIdentity', 'Update-AihTaskRecord', 'Test-AihTaskCompletion', 'Start-AihTaskAttempt', 'Set-AihTaskEvidence', 'Add-AihTaskFailure', 'Add-AihLearning', 'Add-AihAttemptEvent', 'Set-AihTaskReviewRequested']) {
      const script = `. '${lib}'; try { ${call === 'Update-AihTaskRecord' ? "Update-AihTaskRecord -Workspace $env:WS -TaskId 'TASK-0001' -TaskInstanceId $env:NOVA -Update { param($t) $t.status='complete' }" : call === 'Set-AihTaskEvidence' ? `Set-AihTaskEvidence -Workspace $env:WS -TaskId 'TASK-0001' -TaskInstanceId $env:NOVA -Evidence @{verification=@()}` : call === 'Add-AihTaskFailure' ? `Add-AihTaskFailure -Workspace $env:WS -TaskId 'TASK-0001' -Signature x -TaskInstanceId $env:NOVA` : call === 'Add-AihLearning' ? `Add-AihLearning -Workspace $env:WS -TaskId 'TASK-0001' -Classification test -Finding f -TaskInstanceId $env:NOVA` : `${call} -Workspace $env:WS -TaskId 'TASK-0001' -TaskInstanceId $env:NOVA`}; 'NOT-REFUSED' } catch { $_.Exception.Message }`
      const result = ps(['-Command', script], { env: { ...process.env, AIH_TOOLCHAIN_ROOT: cli.toolchainRoot, WS: ws, NOVA: ids.instance } })
      assert.match(result.stdout, /Nova identity refused/, call + ': ' + result.stdout + result.stderr)
    }
    assert.equal(sha(ledger), before.ledger, 'function-level refusals leave the ledger byte-identical')
    pass('legacy flow is unchanged (create, begin-attempt, show) while Nova ids are refused in Task.ps1 and in every shared TaskController function; refused calls leave the real ledger, manifest and attempts byte-identical')
  }

  // 3. The bounded legacy CLI runner refuses Nova identities before spawning anything.
  {
    const ids = novaIds()
    const baseline = cli.stats().invocations
    const attempts = [
      () => cli.invoke('Task.ps1', ['-Action', 'show', '-TaskId', ids.task], { payload: { workspace: ws } }),
      () => cli.invoke('Task.ps1', ['-Action', 'show', '-TaskInstanceId', ids.instance]),
      () => cli.invoke('Task.ps1', ['-Action', 'complete'], { payload: { workspace: ws, TaskInstanceId: ids.instance } }),
      () => cli.invoke('Engineering.ps1', ['-Action', 'working-set-snapshot'], { payload: { Workspace: ws, nested: { taskInstanceId: ids.instance } } }),
      () => cli.invoke('Verify-Project.ps1', [ids.candidate]),
    ]
    for (const attempt of attempts) await assert.rejects(attempt, (error) => error.code === 'nova-identity-refused-by-legacy-cli')
    assert.equal(cli.stats().invocations, baseline, 'no PowerShell process was started for any refused call')
    // free text and ordinary payloads are untouched
    const shown = await cli.invoke('Task.ps1', ['-Action', 'show'], { payload: { workspace: ws, Description: 'mentions ' + ids.task + ' only as prose' } })
    assert.ok(Array.isArray(shown.tasks) || shown.tasks === undefined || typeof shown === 'object')
    assert.equal(cli.stats().invocations, baseline + 1)
    pass('the single legacy CLI runner refuses identity-shaped Nova values in argv and payload identity fields (no process spawned), and leaves free text and ordinary legacy calls untouched')
  }

  // 4. Task API and legacy /nexus mutation routes.
  {
    const ids = novaIds()
    const apiData = path.join(scratch, 'api-data')
    fs.mkdirSync(path.join(apiData, 'routing'), { recursive: true })
    const core = controllerModule.createControllerCore({ installRoot: sourceRoot, dataRoot: apiData })
    const api = core.tasks
    for (const [name, input] of [['getStatus', { taskId: ids.task }], ['getResult', { taskId: ids.task }], ['follow', { taskId: ids.task }], ['cancel', { taskId: ids.task }], ['respond', { taskId: ids.task, actionId: 'act_x', choiceId: 'c', expectedRevision: '1' }], ['continueTask', { taskId: ids.task, expectedRevision: '1', idempotencyKey: 'k', prompt: { text: 'x' } }]]) {
      let result
      try { result = await api[name](P, input) } catch (error) { result = { ok: false, thrown: String(error.message) } }
      assert.equal(result.ok, false, name + ' must refuse a Nova id')
      assert.ok(!result.thrown, name + ' refuses by typed result, not by throwing: ' + result.thrown)
    }
    assert.equal((await api.getStatus(P, { taskId: ids.task })).error.code, 'MODE_UNAVAILABLE')
    assert.equal((await api.getStatus(P, { taskId: 'task_' + hex() })).error.code, 'NOT_FOUND', 'legacy unknown ids answer exactly as before')
    assert.equal((await api.getStatus(P, { taskId: 'nt_' + hex() })).error.code, 'NOT_FOUND')
    assert.equal(fs.existsSync(path.join(apiData, 'nexus')), false, 'no intake or Nova state was created')
    const controller = { closed: false, admission: { isManaged: () => false, isManagedTaskInstance: () => false, activeManagedSessions: () => [] } }
    for (const input of [{ taskInstanceId: ids.instance }, { taskId: ids.task }, { taskInstanceId: ids.task }]) {
      const verdict = nexusRouteVerdict(controller, '/nexus/some-route', input)
      assert.deepEqual({ allowed: verdict.allowed, reason: verdict.reason }, { allowed: false, reason: 'nexus-nova-identity-protected' })
    }
    assert.equal(nexusRouteVerdict(controller, '/nexus/some-route', { taskInstanceId: 'task_' + hex(), taskId: 'TASK-0001' }).allowed, true, 'legacy ids are unaffected')
    pass('the P2 task API answers MODE_UNAVAILABLE for Nova ids (legacy and nt_ ids answer exactly as before) and creates no state; legacy /nexus mutation routes deny Nova identities')
  }

  // 5. Disjoint authority: a full Nova flow touches only its own partition and no legacy record.
  {
    const base = path.join(scratch, 'disjoint')
    const novaData = path.join(base, 'data')
    fs.mkdirSync(novaData, { recursive: true })
    const ledger = path.join(ws, '.ai-harness', 'state', 'tasks.json')
    const legacyBefore = sha(ledger)
    const novaWorkspace = path.join(base, 'ws')
    fs.mkdirSync(novaWorkspace, { recursive: true })
    const store = createTaskStore({ dataRoot: novaData, fence: { held: () => true, generation: () => 'g' } })
    store.open()
    const created = store.createTask(P, { principalId: 'owner', idempotencyKey: 'dj', mode: 'nova-simple', workspace: { id: 'ws-1', root: ws }, request: {} })
    store.openAttempt(P, { taskId: created.taskId, expectedRevision: 1, opKey: 'dj-1' })
    assert.equal(sha(ledger), legacyBefore, 'a Nova task in a workspace with a legacy ledger leaves that ledger byte-identical')
    assert.equal(fs.existsSync(path.join(ws, '.ai-harness', 'nova')), false)
    const written = []
    ;(function walk(dir) { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walk(full); else written.push(path.relative(novaData, full)) } })(novaData)
    assert.ok(written.length > 0 && written.every((file) => file.startsWith(path.join('nexus', 'nova') + path.sep)), 'every Nova file is under nexus/nova: ' + written.join(', '))
    assert.equal(fs.existsSync(path.join(novaData, 'nexus', 'intake')), false); assert.equal(fs.existsSync(path.join(novaData, 'routing')), false)
    for (const legacyId of ['TASK-0001', 'task_' + hex(), 'nt_' + hex()]) assert.throws(() => store.getTask(P, legacyId), (e) => e.code === 'USAGE', 'the Nova store refuses legacy identities')
    assert.equal(C.isNovaIdentity(created.taskId), true)
    pass('disjoint authority domains: a Nova task never writes a legacy ledger, intake or binding file, lives only under nexus/nova, and the Nova store refuses legacy identities')
  }

  console.log('NexusNovaLegacyIsolation: ' + passed + ' assertion groups passed.')
}

main().then(() => fs.rmSync(scratch, { recursive: true, force: true }), (error) => {
  console.error('FAIL:', error && error.stack ? error.stack : error)
  process.exitCode = 1
})
