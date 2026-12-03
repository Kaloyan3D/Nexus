'use strict'

/**
 * P3/N01: REAL process evidence for the Nova journal. Every check here uses a
 * real child process, the real pinned kernel lock
 * (@deepseek-ai/node-addon-system/flock, via host-ownership) and real SIGKILL.
 * Nothing in this file is a simulated crash (those are labelled SIMULATED in
 * NexusNovaJournal.Tests.cjs).
 *
 * What a SIGKILL proves: acknowledged records survive process death because
 * they are written and fsynced before the acknowledgement, and the kernel
 * releases the host lock. It does NOT prove survival of power loss or an OS
 * crash (the fsync path is exercised but the disk's write cache is not).
 * Synthetic data roots only; no listener, no port, no running Nexus touched.
 * Never skips: the pinned DSH app with the flock addon is required.
 */

const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const sourceRoot = path.join(__dirname, '..')
const ownership = require('../config/nexus/host-ownership.cjs')
const { createTaskStore, replay } = require('../config/nexus/task-store.cjs')
const C = require('../config/nexus/contracts.cjs')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-nova-realproc-'))
let passed = 0
function pass(name) { passed += 1; console.log('PASS: ' + name) }
const P = { kind: 'internal' }

const appRoot = [process.env.AIH_HOST_APP, path.join(sourceRoot, 'app'), process.env.AIH_TOOLCHAIN_ROOT && path.join(process.env.AIH_TOOLCHAIN_ROOT, 'app')].filter(Boolean)
  .find((candidate) => fs.existsSync(path.join(candidate, 'node_modules', '@deepseek-ai', 'node-addon-system', 'package.json')))
if (!appRoot) { console.error('FAIL: pinned DSH app with node-addon-system not found (set AIH_HOST_APP); this suite never skips'); process.exit(1) }

const CHILD = `
const own = require(${JSON.stringify(path.join(sourceRoot, 'config', 'nexus', 'host-ownership.cjs'))})
const { createTaskStore } = require(${JSON.stringify(path.join(sourceRoot, 'config', 'nexus', 'task-store.cjs'))})
const cfg = JSON.parse(process.argv[1])
const P = { kind: 'internal' }
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let n = 0
const op = () => cfg.tag + '-' + (n += 1)
;(async () => {
  const lock = await own.acquireHostOwnership({ dataRoot: cfg.dataRoot, appRoot: cfg.appRoot, build: 'child' })
  emit({ event: 'ownership', state: lock.state, generation: lock.generation || null })
  const fence = cfg.forgeGeneration ? { held: () => true, generation: () => cfg.forgeGeneration } : { held: () => lock.state === 'held', generation: () => lock.generation || null }
  const faultPoint = (name, ctx) => { if (cfg.killAt && name === cfg.killAt.point && ctx.type === cfg.killAt.type) process.kill(process.pid, 'SIGKILL') }
  const store = createTaskStore({ dataRoot: cfg.dataRoot, fence, faultPoint })
  store.open()
  emit({ event: 'opened', writable: store.health().writable })
  const view = (id) => store.getTask(P, id)
  const cur = (id) => { const v = view(id); const a = v.attempts.find((x) => x.attemptId === v.currentAttemptId); return { rev: v.revision, attemptId: v.currentAttemptId, arev: a && a.revision } }
  let taskId = cfg.taskId
  if (cfg.scenario === 'intent-then-wait' || cfg.scenario === 'kill-mid-write' || cfg.scenario === 'ack-loop-first' || cfg.scenario === 'hold') {
    if (!taskId) {
      const created = store.createTask(P, { principalId: 'owner', idempotencyKey: 'rp-' + cfg.tag, mode: 'nova-simple', workspace: { id: 'ws-1', root: cfg.workspace }, request: {} })
      taskId = created.taskId
      store.openAttempt(P, { taskId, expectedRevision: 1, opKey: op() })
    }
    emit({ event: 'task', taskId })
  }
  if (cfg.scenario === 'intent-then-wait' || cfg.scenario === 'kill-mid-write') {
    let c = cur(taskId)
    const intent = store.beginEffect(P, { taskId, expectedRevision: c.rev, attemptId: c.attemptId, expectedAttemptRevision: c.arev, kind: 'publish', params: { to: 'remote' }, opKey: op() })
    emit({ event: 'intent-durable', taskId, opId: intent.opId, attemptId: c.attemptId })
    if (cfg.scenario === 'kill-mid-write') {
      store.settleEffect(P, { taskId, attemptId: c.attemptId, opId: intent.opId, opKey: op(), outcome: 'succeeded', result: { remote: 'ok' } })
      emit({ event: 'unexpected-survival' })
    }
  }
  if (cfg.scenario === 'ack-loop' || cfg.scenario === 'ack-loop-first') {
    for (let i = 1; ; i += 1) {
      const c = cur(taskId)
      store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'note', payload: { tag: cfg.tag, i }, opKey: cfg.tag + '-claim-' + i })
      emit({ event: 'ack', i })
    }
  }
  process.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\\n').filter(Boolean)) {
      if (line === 'write') {
        try { const c = cur(taskId); store.recordClaim(P, { taskId, attemptId: c.attemptId, kind: 'note', payload: { late: true }, opKey: op() }); emit({ event: 'write-result', ok: true }) } catch (error) { emit({ event: 'write-result', ok: false, code: error.code || String(error.message) }) }
      } else if (line === 'release') { lock.release().then(() => { emit({ event: 'released' }); process.exit(0) }) }
    }
  })
})().catch((error) => { emit({ event: 'child-error', error: String(error && error.stack || error) }); process.exit(2) })
`

function spawnChild(config) {
  const child = childProcess.spawn(process.execPath, ['-e', CHILD, JSON.stringify({ appRoot, ...config })], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, AIH_HOST_APP: appRoot } })
  const events = []
  const waiters = []
  let exited = null
  let buffer = ''
  child.stdout.on('data', (chunk) => {
    buffer += String(chunk)
    let index
    while ((index = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (line) { events.push(JSON.parse(line)); flush() } }
  })
  const exit = new Promise((resolve) => child.on('exit', (code, signal) => { exited = { code, signal }; flush(); resolve(exited) }))
  function flush() { for (const waiter of waiters.splice(0)) waiter() }
  const next = (name, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for ' + name + '; saw ' + JSON.stringify(events))), timeoutMs)
    const check = () => {
      const found = events.findIndex((event) => event.event === name)
      if (found >= 0) { clearTimeout(timer); resolve(events.splice(found, 1)[0]); return }
      if (exited) { clearTimeout(timer); reject(new Error('child exited (' + JSON.stringify(exited) + ') before ' + name + '; saw ' + JSON.stringify(events))); return }
      waiters.push(check)
    }
    check()
  })
  return { child, events, next, exit, kill: () => child.kill('SIGKILL'), send: (line) => child.stdin.write(line + '\n') }
}

const dirs = (label) => {
  const base = fs.mkdtempSync(path.join(scratch, label + '-'))
  const dataRoot = path.join(base, 'data'); const workspace = path.join(base, 'ws')
  fs.mkdirSync(dataRoot, { recursive: true }); fs.mkdirSync(workspace, { recursive: true })
  return { base, dataRoot, workspace }
}

/** Acquire the lock as the "next host" and open the store under it. */
async function takeOver(dataRoot) {
  const lock = await ownership.acquireHostOwnership({ dataRoot, appRoot, build: 'parent' })
  assert.equal(lock.state, 'held', 'the dead host\'s lock must be free: ' + JSON.stringify({ state: lock.state, reason: lock.reason }))
  const store = createTaskStore({ dataRoot, fence: { held: () => true, generation: () => lock.generation } })
  store.open()
  return { lock, store }
}
function verifyChain(store, taskId) {
  const task = replay(taskId, fs.readFileSync(store.journalPath(taskId)), null)
  return task
}

async function main() {
  // 1. SIGKILL after a durable intent, before any outcome.
  {
    const d = dirs('intent-kill')
    const holder = spawnChild({ ...d, scenario: 'intent-then-wait', tag: 'a' })
    const first = await holder.next('ownership'); assert.equal(first.state, 'held')
    const intent = await holder.next('intent-durable')
    holder.kill()
    const exit = await holder.exit
    assert.equal(exit.signal, 'SIGKILL')
    const { lock, store } = await takeOver(d.dataRoot)
    assert.notEqual(lock.generation, first.generation, 'a new host generation')
    const view = store.getTask(P, intent.taskId)
    assert.equal(view.health, 'ok'); assert.equal(view.effects.length, 1); assert.equal(view.effects[0].state, 'intended', 'the acknowledged intent survived the kill')
    const report = store.recover(P)
    assert.deepEqual(report.effectsHeld.map((e) => e.opId), [intent.opId])
    const after = store.getTask(P, intent.taskId)
    assert.equal(after.effects[0].state, 'held'); assert.equal(after.state, 'held'); assert.equal(verifyChain(store, intent.taskId).health, 'ok')
    assert.equal(JSON.parse(fs.readFileSync(store.epochPath, 'utf8')).generation, lock.generation)
    await lock.release()
    pass('REAL: SIGKILL after a durable intent: the lock is released by the kernel, the intent survives, recovery holds it as uncertain and never re-dispatches it')
  }

  // 2. SIGKILL in the middle of a journal write: a genuinely torn record.
  {
    const d = dirs('torn-kill')
    const holder = spawnChild({ ...d, scenario: 'kill-mid-write', tag: 'b', killAt: { point: 'mid-write', type: 'effect_outcome' } })
    await holder.next('ownership')
    const intent = await holder.next('intent-durable')
    const exit = await holder.exit
    assert.equal(exit.signal, 'SIGKILL', 'the child killed itself mid-write')
    assert.equal(holder.events.some((e) => e.event === 'unexpected-survival'), false)
    const { lock, store } = await takeOver(d.dataRoot)
    const raw = fs.readFileSync(store.journalPath(intent.taskId))
    assert.notEqual(raw[raw.length - 1], 0x0a, 'the file really ends in a partial record')
    assert.equal(store.getTask(P, intent.taskId).health, 'torn-tail')
    assert.equal(store.getTask(P, intent.taskId).effects[0].state, 'intended', 'the unacknowledged outcome is not visible')
    const report = store.recover(P)
    assert.equal(report.tailsRepaired.length, 1); assert.equal(report.effectsHeld.length, 1)
    const view = store.getTask(P, intent.taskId)
    assert.equal(view.health, 'ok'); assert.equal(view.effects[0].state, 'held'); assert.equal(verifyChain(store, intent.taskId).health, 'ok')
    await lock.release()
    pass('REAL: SIGKILL mid-write leaves a torn record: detected, never acknowledged, repaired under the new owner; the unsettled op is held')
  }

  // 3. Repeated kill/restart while acknowledging writes: no acknowledged record is ever lost, none duplicated.
  {
    const d = dirs('ack-loop')
    let taskId = null
    const acked = new Set()
    for (const [round, killAfter] of [3, 9, 1, 17].entries()) {
      const tag = 'r' + round
      const run = spawnChild({ ...d, scenario: round === 0 ? 'ack-loop-first' : 'ack-loop', tag, ...(taskId ? { taskId } : {}) })
      const own = await run.next('ownership'); assert.equal(own.state, 'held')
      await run.next('opened')
      if (!taskId) taskId = (await run.next('task')).taskId
      let last = 0
      while (last < killAfter) { last = (await run.next('ack')).i; acked.add(tag + '-claim-' + last) }
      run.kill(); await run.exit
      const { lock, store } = await takeOver(d.dataRoot)
      store.recover(P)
      const view = store.getTask(P, taskId)
      assert.equal(view.health, 'ok')
      const claims = view.evidence.map((e) => e.payload && e.payload.tag + '-claim-' + e.payload.i)
      for (const key of acked) assert.ok(claims.includes(key), 'acknowledged claim ' + key + ' survived round ' + round)
      assert.equal(new Set(claims).size, claims.length, 'no claim was duplicated')
      const extra = claims.length - acked.size
      assert.ok(extra >= 0 && extra <= 1, 'at most the one in-flight, unacknowledged claim may also be durable (got ' + extra + ')')
      for (const key of claims) acked.add(key)   // the durable-but-unacked one is now a fact too
      assert.equal(verifyChain(store, taskId).health, 'ok')
      await lock.release()
    }
    pass('REAL: four SIGKILL/restart rounds at varying points: every acknowledged record survived, none duplicated, at most one in-flight record durable, chain valid after each recovery')
  }

  // 4. Contention and fencing between real processes.
  {
    const d = dirs('contention')
    const holder = spawnChild({ ...d, scenario: 'hold', tag: 'c' })
    const own = await holder.next('ownership'); assert.equal(own.state, 'held')
    await holder.next('opened')
    const { taskId } = await holder.next('task')
    // a second real process cannot take the lock and cannot write
    const rival = spawnChild({ ...d, scenario: 'hold-rival', tag: 'd', taskId })
    const rivalOwn = await rival.next('ownership'); assert.equal(rivalOwn.state, 'contended')
    const rivalOpen = await rival.next('opened'); assert.equal(rivalOpen.writable, false)
    const size = fs.statSync(path.join(d.dataRoot, 'nexus', 'nova', 'tasks', taskId, 'journal.jsonl')).size
    rival.send('write')
    const attempt = await rival.next('write-result'); assert.deepEqual({ ok: attempt.ok, code: attempt.code }, { ok: false, code: 'NOT_OWNER' })
    assert.equal(fs.statSync(path.join(d.dataRoot, 'nexus', 'nova', 'tasks', taskId, 'journal.jsonl')).size, size, 'the contender wrote nothing')
    rival.send('release'); await rival.next('released').catch(() => {}); rival.kill(); await rival.exit
    // the legitimate holder still writes
    holder.send('write'); assert.equal((await holder.next('write-result')).ok, true)
    // a process that ignores the lock and forges a generation fences the legitimate holder instead of corrupting it
    const rogue = spawnChild({ ...d, scenario: 'hold-rival', tag: 'e', taskId, forgeGeneration: 'forged-generation' })
    await rogue.next('ownership'); await rogue.next('opened')
    holder.send('write')
    const fenced = await holder.next('write-result')
    assert.deepEqual({ ok: fenced.ok, code: fenced.code }, { ok: false, code: 'STALE_GENERATION' }, 'the displaced holder refuses to write')
    rogue.kill(); await rogue.exit
    holder.kill(); await holder.exit
    const { lock, store } = await takeOver(d.dataRoot)
    assert.equal(store.getTask(P, taskId).health, 'ok')
    assert.equal(verifyChain(store, taskId).health, 'ok')
    await lock.release()
    pass('REAL: a contending host cannot lock or write; a lock-ignoring process that takes over the epoch fences the previous holder (no interleaved writers, journal stays valid)')
  }

  console.log('NexusNovaDurability.RealProcess: ' + passed + ' assertion groups passed.')
}

main().then(() => fs.rmSync(scratch, { recursive: true, force: true }), (error) => {
  console.error('FAIL:', error && error.stack ? error.stack : error)
  process.exitCode = 1
})
