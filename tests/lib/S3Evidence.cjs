'use strict'

/**
 * S3Evidence — the complete lifecycle evidence of the Nexus → Sentry → Nexus loop, captured BEFORE the disposable ledger and runtime are deleted.
 * Test-side only: it reads the Nexus feature-ledger view and (read-only) the Sentry CLI; it never changes either and never decides acceptance.
 *
 *  - recordingCli(cli, log): wraps the CLI adapter so every mutating call and every status CHANGE is recorded with its request (summarized: never the prompt text,
 *    never a credential) and its response envelope kind/code/cause plus a clipped copy of the data. This is what shows WHY a retest never produced a verdict.
 *  - retestLifecycle(view, cliLog): the original run and finding, the retest request, the retest run, revision and content identity, agent identity and
 *    provider/model, the parent and agent terminal statuses, the per-finding verdict (or WHY there is none), failure reasons, and the effects/CLI calls involved.
 *  - finalLifecycle(view, ...): the exact final revision and content identity, the final source itself, and EVERY reported finding with its location, evidence,
 *    severity, confidence, triage, state, whether it concerns the repaired defect and whether independent deterministic tests cover the alleged failure.
 *  - classify(...): the A–E outcome class, kept apart from harness success. B-versus-C needs a deterministic probe per finding (adjudication), which is recorded
 *    separately and never guessed here.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex')
const sha1 = (v) => crypto.createHash('sha1').update(v).digest('hex')
const clip = (v, n = 300) => (v === undefined || v === null ? null : String(v).slice(0, n))
const json = (v, n = 1800) => { try { return JSON.stringify(v).slice(0, n) } catch { return null } }

const RECORDED = ['runStart', 'runRetest', 'runResult', 'runShow', 'runCancel', 'projectAdd', 'projectUpdate']

/** Summarize a call's request without any prompt text or credential. */
function summarizeArgs(method, args) {
  const o = args && args[0]
  if (method === 'runRetest' && o) return { projectId: clip(o.projectId, 60), items: (o.findings || []).map((f) => ({ runId: f.runId, findingId: f.findingId })), who: o.who, timeoutMs: o.timeoutMs, agents: o.agents || null }
  if (method === 'runStart' && o) return { projectId: clip(o.projectId, 60), mode: o.mode, depth: o.depth || null, revisionId: clip(o.revisionId, 60), paths: Array.isArray(o.paths) ? o.paths.length : null, agents: o.agents || null, timeoutMs: o.timeoutMs || null, instructionsDigest: o.instructions ? sha256(String(o.instructions)).slice(0, 16) : null }
  if (typeof o === 'string') return { id: clip(o, 80) }
  return {}
}
/** Operation and run identifiers found anywhere in a response, so they are explicit evidence and not buried in a clipped copy. */
function extractIds(data) { const t = json(data, 200000) || ''; return { operationIds: [...new Set(t.match(/dop_[0-9A-Za-z]{10,40}/g) || [])], runIds: [...new Set(t.match(/run_[0-9A-Z]{26}/g) || [])] } }
const summarizeResult = (r) => ({ kind: r && r.kind, code: clip(r && r.code, 60), cause: clip(r && r.cause, 80), message: clip(r && (r.message || (r.error && r.error.message)), 240), ...extractIds(r && (r.data !== undefined ? r.data : r.envelope)), dataClip: json(r && (r.data !== undefined ? r.data : r.envelope), 1800) })

/** Wrap the CLI adapter: mutating/identity calls and status CHANGES are logged in `log`; everything else (stats, capabilities, ...) passes through untouched. */
function recordingCli(cli, log, now = () => new Date().toISOString(), opts = {}) {
  const out = {}
  const lastStatus = new Map()
  for (const key of Object.keys(cli)) {
    const fn = cli[key]
    if (typeof fn !== 'function') { out[key] = fn; continue }
    if (RECORDED.includes(key)) {
      out[key] = async (...args) => {
        // a policy guard refuses BEFORE anything is sent: the call never reaches Sentry, and the refusal is recorded as such
        const why = opts.guard && (key === 'runStart' || key === 'runRetest') ? opts.guard(key, args) : null
        if (why) { const r0 = { kind: 'refused', code: 'NEXUS_POLICY_REFUSED', cause: 'policy', message: why }; log.push({ seq: log.length + 1, at: now(), method: key, request: summarizeArgs(key, args), ms: 0, policyRefused: true, response: summarizeResult(r0) }); return r0 }
        const t0 = Date.now(); const r = await fn(...args); log.push({ seq: log.length + 1, at: now(), method: key, request: summarizeArgs(key, args), ms: Date.now() - t0, response: summarizeResult(r) }); return r }
    } else if (key === 'runStatus') {
      out[key] = async (...args) => {
        const r = await fn(...args); const id = String(args[0]); const d = r && r.data; const st = d && (d.run && d.run.status || d.status); const sig = String(st) + '|' + Boolean(d && d.tokens)
        if (lastStatus.get(id) !== sig) { lastStatus.set(id, sig); log.push({ seq: log.length + 1, at: now(), method: 'runStatus', request: { id: clip(id, 80) }, response: { kind: r && r.kind, status: clip(st, 40), tokensPresent: Boolean(d && d.tokens), dataClip: json(d, 700) } }) }
        return r
      }
    } else out[key] = fn
  }
  return Object.freeze(out)
}

/** Read-only queries of the Sentry side for the given runs: the parent and the agent-level states as Sentry itself reports them. */
async function sentryRunStates(cli, runIds) {
  const rows = []
  for (const runId of runIds) {
    const row = { runId }
    try { const r = await cli.runShow(runId); row.show = summarizeResult(r); const run = r && r.data && (r.data.run || r.data); row.parentStatus = run && run.status ? String(run.status) : null; const ag = run && (run.agentRuns || r.data.agentRuns); row.agentRuns = Array.isArray(ag) ? ag.map((a) => ({ id: clip(a.id, 60), stack: clip(a.agentStackId, 40), status: clip(a.status, 40), failure: a.failure ? json(a.failure, 200) : null })) : null } catch (e) { row.showError = clip(e && e.message, 160) }
    try { const r = await cli.runStatus(runId); row.status = summarizeResult(r) } catch (e) { row.statusError = clip(e && e.message, 160) }
    rows.push(row)
  }
  return rows
}

const verdictOf = (v, t, item) => { const f = v.findings[item.runId + ':' + item.findingId]; return { findingKey: item.runId + ':' + item.findingId, findingId: item.findingId, sourceRunId: item.runId, findingState: f ? f.state : null, verdict: f && f.retest && f.retest.retestKey === t.retestKey ? f.retest.verdict : null, retestRecord: f && f.retest ? { retestKey: f.retest.retestKey, verdict: f.retest.verdict || null, revisionId: f.retest.revisionId || null } : null } }

function whyNoVerdict(t, run, cliRetest) {
  if (t.conclusion && t.conclusion.accepted === false) return 'retest-evidence-rejected'
  if (t.conclusion) return null
  if (!t.runId) return cliRetest && cliRetest.response && cliRetest.response.kind !== 'ok' ? 'retest-start-answered-' + cliRetest.response.kind + (cliRetest.response.code ? ':' + cliRetest.response.code : '') : 'retest-planned-but-no-run-was-started'
  if (!run) return 'retest-run-unknown-to-the-ledger'
  return 'retest-run-not-concluded:' + run.status
}

/** @returns {object[]} one entry per retest of the feature, plus the retest-related CLI calls and effects */
function retestLifecycle(view, cliLog = []) {
  const retestCalls = cliLog.filter((e) => e.method === 'runRetest')
  return view.retestOrder.map((key, i) => {
    const t = view.retests[key]; const run = t.runId ? view.runs[t.runId] : null; const c = t.conclusion
    const cliRetest = retestCalls[i] || retestCalls[retestCalls.length - 1] || null
    const verdicts = t.items.map((it) => verdictOf(view, t, it))
    const effects = Object.values(view.effects).filter((e) => (e.params && e.params.retestKey === key) || (e.kind === 'run-retest')).map((e) => ({ kind: e.kind, state: e.state, opKey: clip(e.opKey, 80), params: json(e.params, 400), result: json(e.result, 400) }))
    return {
      retestKey: key, attemptKey: t.attemptKey, revisionId: t.revisionId, contentHash: t.contentHash, who: t.who, agentsRequested: t.agents, timeoutMs: t.timeoutMs,
      request: { items: t.items.map((x) => ({ originalRunId: x.runId, originalFindingId: x.findingId, agentStackId: x.agentStackId })), cliCall: cliRetest ? { at: cliRetest.at, request: cliRetest.request } : null },
      response: cliRetest ? { at: cliRetest.at, ms: cliRetest.ms, ...cliRetest.response } : null,
      retestRunId: t.runId || null, run: run ? { status: run.status, mode: run.mode, depth: run.depth, revisionId: run.revisionId, opKey: clip(run.opKey, 80) } : null,
      concluded: Boolean(c), accepted: c ? c.accepted : null, outcome: c ? (c.outcome || null) : null, evidenceClass: c ? c.evidenceClass : null, reasons: c ? (c.reasons || []).map((x) => clip(x, 160)) : [],
      agents: c ? (c.agents || []).map((a) => ({ agentRunId: a.agentRunId, agentStackId: a.agentStackId, status: a.status, adapterId: a.adapterId, provider: a.provider || null, modelId: a.modelId || null, failure: a.failure || null, usage: a.usage || null })) : [],
      verdicts, verdictStatus: verdicts.length && verdicts.every((x) => ['no_longer_reproduces', 'still_reproduces'].includes(x.verdict)) ? 'verdict' : (verdicts.some((x) => x.verdict === 'cannot_tell') ? 'inconclusive' : 'missing'),
      whyNoVerdict: verdicts.every((x) => ['no_longer_reproduces', 'still_reproduces'].includes(x.verdict)) ? null : (verdicts.some((x) => x.verdict === 'cannot_tell') ? 'the agent answered cannot_tell' : whyNoVerdict(t, run, cliRetest)),
      effects,
    }
  })
}

/** The final tree as it was scanned: path → { sha256, bytes, text } and a digest over the sorted pairs. */
function sourceIdentity(files) {
  const out = {}; const h = crypto.createHash('sha256')
  for (const p of Object.keys(files).sort()) { const s = sha256(files[p]); out[p] = { sha256: s, bytes: Buffer.byteLength(files[p]), text: files[p] }; h.update(p + '\0' + s + '\n') }
  return { files: out, treeDigest: h.digest('hex') }
}

/**
 * @param {object} view the feature-ledger view
 * @param {{ files: Object<string,string>, classify: (finding)=>({kind:string,defectId?:string}), acceptance: {checks:{name:string,pass:boolean}[]}, defect: {id:string, acceptance:string[]} }} ctx
 */
function finalLifecycle(view, ctx) {
  const att = Object.values(view.attempts).find((a) => a.positionKind === 'feature-final') || null
  if (!att) return { present: false }
  const run = att.evidence && att.evidence.runId ? view.runs[att.evidence.runId] : null
  const rev = att.revisionId ? view.revisions[att.revisionId] : null
  const byName = new Map(((ctx.acceptance && ctx.acceptance.checks) || []).map((c) => [c.name, c.pass]))
  const defectChecks = (ctx.defect ? ctx.defect.acceptance : []).map((n) => ({ name: n, pass: byName.get(n) === true }))
  const findings = Object.values(view.findings).filter((f) => run && f.runId === run.runId).map((f) => {
    // a finding concerns the repaired defect only if it is near the defect AND speaks of it (two defect keywords): proximity alone also catches unrelated functions of the same file
    const text = ((f.title || '') + ' ' + (f.description || '') + ' ' + (f.actualBehavior || '')).toLowerCase(); const kw = ((ctx.defect && ctx.defect.keywords) || []).filter((k) => text.includes(String(k).toLowerCase())).length
    const cls = ctx.classify(f); const nearOrNamed = cls.kind === 'defect' && cls.defectId === (ctx.defect && ctx.defect.id); const concerns = nearOrNamed && kw >= 2
    return {
      findingKey: f.key, findingId: f.findingId, runId: f.runId, agentRunId: f.agentRunId, sourceAgentStackId: f.sourceAgentStackId, title: clip(f.title, 200), category: f.category, severity: f.severity, confidence: f.confidence,
      locations: f.locations, evidenceIds: f.evidenceIds, description: clip(f.description, 700), expectedBehavior: clip(f.expectedBehavior, 300), actualBehavior: clip(f.actualBehavior, 300), reproductionSteps: f.reproductionSteps, rootCause: clip(f.rootCause, 300), recommendedFix: clip(f.recommendedFix, 400),
      triage: f.triage ? { class: f.triage.class, reasons: f.triage.reasons, duplicateOf: f.triage.duplicateOf || null } : null, state: f.state,
      reproducible: 'not-established: Sentry reports no reproduction verdict for a scan finding; its own reproductionSteps are quoted, and a deterministic probe is recorded in the adjudication',
      concernsTheRepairedDefect: concerns, concernsBasis: { nearTheDefectOrNamedByKeywords: nearOrNamed, defectKeywordsInTheText: kw },
      independentDeterministicCoverage: concerns ? { covered: true, checks: defectChecks, allPassOnTheFinalTree: defectChecks.every((c) => c.pass) } : { covered: false, note: 'no independent acceptance check names this alleged failure; adjudication by an offline probe is required' },
    }
  })
  const id = sourceIdentity(ctx.files || {})
  return {
    present: true, attemptKey: att.key, positionKind: att.positionKind, profile: att.profile, revisionId: att.revisionId, revisionContentHash: rev ? rev.contentHash : null, revisionHashMatches: rev ? rev.hashMatches : null,
    candidate: att.candidate ? { candidateId: att.candidate.candidateId, snapshotDigest: att.candidate.snapshotDigest, manifestDigest: att.candidate.manifestDigest || null } : null, treeDigest: att.treeDigest || null, sourceIdentity: id,
    runId: run ? run.runId : null, run: run ? { status: run.status, mode: run.mode, depth: run.depth, revisionId: run.revisionId } : null,
    evidence: att.evidence ? { outcome: att.evidence.outcome, accepted: att.evidence.accepted, evidenceClass: att.evidence.evidenceClass, digest: att.evidence.digest, facts: att.evidence.facts || null, agents: (att.evidence.agents || []).map((a) => ({ agentRunId: a.agentRunId, agentStackId: a.agentStackId, status: a.status, adapterId: a.adapterId, provider: a.provider || null, modelId: a.modelId || null, failure: a.failure || null, usage: a.usage || null })) } : null,
    findings, findingCount: findings.length, blockingFindingKeys: (view.blockingFindings || []).map((f) => f.key), independentAcceptanceOnFinalTree: { checks: ((ctx.acceptance && ctx.acceptance.checks) || []).map((c) => ({ name: c.name, pass: c.pass })) },
  }
}

/** The findings of one run IN FULL (everything the agent wrote, with the source excerpt around each location), for the baseline the retest binds to. `files` = path → text of the scanned source. */
function findingsOfRun(view, runId, files) {
  return Object.values(view.findings).filter((f) => f.runId === runId).map((f) => ({
    findingKey: f.key, findingId: f.findingId, runId: f.runId, agentRunId: f.agentRunId, sourceAgentStackId: f.sourceAgentStackId, title: clip(f.title, 200), category: f.category, severity: f.severity, confidence: f.confidence,
    locations: f.locations, evidenceIds: f.evidenceIds, description: clip(f.description, 700), expectedBehavior: clip(f.expectedBehavior, 300), actualBehavior: clip(f.actualBehavior, 300), reproductionSteps: f.reproductionSteps, rootCause: clip(f.rootCause, 300), recommendedFix: clip(f.recommendedFix, 400),
    triage: f.triage ? { class: f.triage.class, reasons: f.triage.reasons, duplicateOf: f.triage.duplicateOf || null, fingerprint: f.triage.fingerprint || null } : null, state: f.state, revisionId: f.revisionId,
    sourceExcerpts: (f.locations || []).map((l) => ({ path: l.path, line: l.line, excerpt: excerptOf(files && files[l.path], l.line) })),
  }))
}

/** Only the authorized QA agent may ever be named: a start must list exactly it, a retest must use the explicit `all` form listing exactly it (never the agent-less `reporter` form that makes Sentry check every stack). */
function authorizedAgentGuard(allowed) {
  const same = (a) => Array.isArray(a) && a.length === allowed.length && a.every((x, i) => x === allowed[i])
  return (method, args) => {
    const o = (args && args[0]) || {}
    if (method === 'runStart' && !same(o.agents)) return 'a Sentry start must name exactly the authorized QA agent(s) ' + JSON.stringify(allowed) + ', not ' + JSON.stringify(o.agents === undefined ? null : o.agents)
    if (method === 'runRetest' && !(o.who === 'all' && same(o.agents))) return 'a Sentry retest must use the explicit form (who all) naming exactly ' + JSON.stringify(allowed) + ', not who ' + JSON.stringify(o.who) + ' agents ' + JSON.stringify(o.agents === undefined ? null : o.agents)
    return null
  }
}

/** The git object id of a blob and of a (nested) tree, computed without git; modes are the manifest's ('100644' / '100755'). */
const gitBlobId = (text) => sha1(Buffer.concat([Buffer.from('blob ' + Buffer.byteLength(text) + '\0'), Buffer.from(text)]))
function gitTreeId(entries) {
  const build = (items) => {
    const dirs = new Map(); const files = []
    for (const e of items) { const i = e.path.indexOf('/'); if (i < 0) files.push({ name: e.path, mode: e.mode, id: e.gitBlobId }); else { const d = e.path.slice(0, i); (dirs.get(d) || dirs.set(d, []).get(d)).push({ ...e, path: e.path.slice(i + 1) }) } }
    const rows = [...files.map((f) => ({ name: f.name, mode: f.mode.replace(/^0+/, ''), id: f.id })), ...[...dirs].map(([name, sub]) => ({ name, mode: '40000', id: build(sub), dir: true }))]
    rows.sort((a, b) => { const x = a.name + (a.dir ? '/' : ''); const y = b.name + (b.dir ? '/' : ''); return Buffer.compare(Buffer.from(x), Buffer.from(y)) })
    const body = Buffer.concat(rows.map((r) => Buffer.concat([Buffer.from(r.mode + ' ' + r.name + '\0'), Buffer.from(r.id, 'hex')])))
    return sha1(Buffer.concat([Buffer.from('tree ' + body.length + '\0'), body]))
  }
  return build(entries)
}
/** One candidate as it really is: every file with its manifest mode, sha256, git blob id and TEXT, plus the manifest/snapshot digests and the git tree id. `opened` = store.open(candidate). */
function snapshotIdentity(opened, candidate) {
  const entries = []
  for (const e of opened.manifest.entries) { if (e.deleted) continue; const text = e.mode === '120000' ? String(e.target) : opened.readBlob(e.blob).toString('utf8'); entries.push({ path: e.path, mode: e.mode, sha256: sha256(text), gitBlobId: gitBlobId(text), bytes: Buffer.byteLength(text), text }) }
  entries.sort((a, b) => (a.path < b.path ? -1 : 1))
  const h = crypto.createHash('sha256'); for (const e of entries) h.update(e.path + '\0' + e.mode + '\0' + e.sha256 + '\n')
  return { candidateId: candidate && candidate.candidateId, snapshotDigest: candidate && candidate.snapshotDigest, manifestDigest: candidate && candidate.manifestDigest || null, treeDigest: h.digest('hex'), gitTreeId: gitTreeId(entries), fileCount: entries.length, entries }
}
/** A few numbered lines around a location, so a finding can be challenged against the exact source it was made on. */
function excerptOf(text, line, radius = 6) {
  if (typeof text !== 'string' || !Number.isInteger(line) || line < 1) return null
  const lines = text.split('\n'); const from = Math.max(1, line - radius); const to = Math.min(lines.length, line + radius)
  return { from, to, lines: lines.slice(from - 1, to).map((l, i) => (from + i) + ': ' + l) }
}
/** Write, fsync, re-read and compare: the evidence is "persisted" only when the bytes read back equal the bytes written. Never throws. */
function persistVerified(file, text, io = fs) {   // `io` is injectable so the read-back check itself can be tested
  const tmp = file + '.tmp-' + process.pid
  try {
    const fd = io.openSync(tmp, 'w'); try { io.writeSync(fd, text); io.fsyncSync(fd) } finally { io.closeSync(fd) }
    io.renameSync(tmp, file)
    const back = io.readFileSync(file, 'utf8'); const ok = back === text
    return { ok, file, bytes: Buffer.byteLength(text), sha256: sha256(text), readBackSha256: sha256(back), error: ok ? null : 'the bytes read back differ from the bytes written' }
  } catch (e) { try { fs.rmSync(tmp, { force: true }) } catch { /* nothing */ } return { ok: false, file, bytes: Buffer.byteLength(text), sha256: sha256(text), error: clip(e && e.message, 200) } }
}

/**
 * The A–E class. Harness success is NOT an input: only what happened to the product and the provider.
 *  A retest confirms the fix and the final QA agrees · B retest confirms the fix but the final QA produces unsupported findings ·
 *  C independent tests are insufficient and Sentry found a genuine remaining defect · D retest inconclusive or unavailable · E infrastructure/provider failure.
 * `adjudication` (per final finding: 'genuine' | 'unsupported' | 'undecidable') is produced by deterministic offline probes AFTER the run; without it a run that
 * has findings after a confirmed retest is `B-or-C-pending-adjudication`, never silently B.
 */
function classify({ baselineOutcome = 'detected-actionable', infrastructureFailures = [], retestVerdictStatus, retestVerdict, independentFixed, finalUsable, finalFindings = [], adjudication = null }) {
  if (infrastructureFailures.length) return { category: 'E', basis: 'infrastructure or provider failure: ' + infrastructureFailures.slice(0, 4).join('; ') }
  // the loop stops before any repair when the baseline scan found nothing for the seeded defect or triaged it as not actionable: that is a RESULT of the scan (a miss), neither a missing retest nor an infrastructure failure
  if (baselineOutcome === 'missed') return { category: 'baseline-miss', basis: 'the usable baseline scan reported no finding for the seeded defect, so no repair, retest or acceptance step was reached' }
  if (baselineOutcome === 'detected-not-actionable') return { category: 'baseline-not-actionable', basis: 'the seeded defect was reported but triaged as not actionable, so no repair was started' }
  if (retestVerdictStatus !== 'verdict') return { category: 'D', basis: 'the retest is ' + retestVerdictStatus + ' (no finding-specific verdict was obtained)' }
  if (retestVerdict === 'still_reproduces' && independentFixed) return { category: 'B-or-C-pending-adjudication', basis: 'the retest says the defect still reproduces while the independent acceptance says it is fixed: a disagreement to adjudicate with a probe' }
  if (retestVerdict === 'still_reproduces') return { category: 'not-fixed', basis: 'the retest and the independent acceptance both say the defect is not fixed' }
  if (!finalUsable) return { category: 'E', basis: 'the mandatory final QA did not produce usable evidence' }
  if (!finalFindings.length) return independentFixed ? { category: 'A', basis: 'the retest confirms the fix, the independent acceptance agrees and the final QA reports nothing' } : { category: 'C', basis: 'the final QA is clean but the independent acceptance says the defect is not fixed' }
  if (!adjudication) return { category: 'B-or-C-pending-adjudication', basis: 'the retest confirms the fix; the final QA reports ' + finalFindings.length + ' finding(s) that need a deterministic probe each' }
  if (adjudication.some((a) => a.verdict === 'genuine')) return { category: 'C', basis: 'at least one final finding is a genuine remaining defect that the independent acceptance does not cover' }
  if (adjudication.some((a) => a.verdict === 'undecidable')) return { category: 'B-or-C-pending-adjudication', basis: 'some final findings cannot be decided by a deterministic probe' }
  return { category: 'B', basis: 'the retest confirms the fix and every final finding was probed as unsupported' }
}

module.exports = { findingsOfRun, recordingCli, authorizedAgentGuard, sentryRunStates, retestLifecycle, finalLifecycle, sourceIdentity, snapshotIdentity, gitBlobId, gitTreeId, excerptOf, persistVerified, extractIds, classify, summarizeArgs, summarizeResult }
