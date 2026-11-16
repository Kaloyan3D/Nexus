'use strict'
// Mutation check of the Nexus ↔ Sentry integration's decision branches. Reproducible: node tests/mutation/mutate-sentry.cjs [name-regexp].
// Each mutation edits ONE decision (restored afterwards) and must be CAUGHT: at least one suite fails. A mutant whose anchor text no longer exists is reported (a stale
// mutation is a failure of the check itself). Exit code 1 if anything escapes or an anchor is missing.
const fs = require('fs'); const cp = require('child_process'); const path = require('path')
const root = path.join(__dirname, '..', '..')
const SUITES = ['tests/NexusNovaSentry.Core.Tests.cjs', 'tests/NexusNovaSentry.Tests.cjs', 'tests/NexusNovaSentry.Recovery.Tests.cjs', 'tests/NexusNovaSentry.Foundation.Tests.cjs']
const SC = 'config/nexus/sentry-contract.cjs'; const SS = 'config/nexus/sentry-scope.cjs'; const SP = 'config/nexus/sentry-policy.cjs'; const SK = 'config/nexus/sentry-cli.cjs'
const SL = 'config/nexus/sentry-ledger.cjs'; const SV = 'config/nexus/sentry-verifier.cjs'; const SI = 'config/nexus/sentry-integration.cjs'; const F = 'config/nexus/nova-foundation.cjs'
const M = [
  // ── contract: how Sentry's answers are judged ──
  ['C1 contract: INTERNAL_ERROR on a mutating call is a definite refusal', SC, "return { kind: mutating ? 'uncertain' : 'failed', ...base, cause: 'error:' + code }", "return { kind: 'refused', ...base, cause: 'error:' + code }"],
  ['C2 contract: a timeout of a mutating call is not uncertain', SC, "if (run.timedOut) return { kind: mutating ? 'uncertain' : 'failed', cause: 'timeout' }", "if (run.timedOut) return { kind: 'failed', cause: 'timeout' }"],
  ['C3 contract: RESPONSE_TOO_LARGE is not recognized as too-large', SC, "|| code === 'RESPONSE_TOO_LARGE') return { kind: 'too-large'", "|| false) return { kind: 'too-large'"],
  ['C4 contract: INTERNAL_ERROR counts as a definite non-event', SC, "'PROVIDER_NOT_READY', 'PROTOCOL_VERSION_MISMATCH'])", "'PROVIDER_NOT_READY', 'PROTOCOL_VERSION_MISMATCH', 'INTERNAL_ERROR'])"],
  ['C5 contract: a result of another revision is accepted', SC, "if (rev.id !== exp.revisionId) bad('revision-id-mismatch')", ''],
  ['C6 contract: a snapshot of another revision is accepted', SC, "if (snap.projectRevisionId !== exp.revisionId) bad('snapshot-revision-mismatch')", ''],
  ['C7 contract: a revision with another content hash is accepted', SC, "if (exp.contentHash && rev.contentHash !== exp.contentHash) bad('revision-content-hash-mismatch')", ''],
  ['C8 contract: hashVersion 2 is not required', SC, "if (rev.hashVersion !== REQUIRED.hashVersion) bad('hash-version-not-' + REQUIRED.hashVersion)", ''],
  ['C9 contract: a snapshot hash different from the revision hash is accepted', SC, "if (snap.contentHash !== rev.contentHash) bad('snapshot-hash-differs-from-revision')", ''],
  ['C10 contract: a run of another mode is accepted', SC, "if (run.mode !== exp.mode) bad('mode-mismatch')", ''],
  ['C11 contract: another depth is accepted', SC, "if (exp.depth && depth !== exp.depth) bad('depth-mismatch:' + String(depth))", ''],
  ['C12 contract: a TargetSpec of another snapshot is accepted', SC, "if (s.snapshotId !== snap.id) bad('target-spec-snapshot-mismatch')", ''],
  ['C13 contract: other target paths are accepted', SC, "if (JSON.stringify(got) !== JSON.stringify(want)) bad('target-spec-paths-mismatch')", ''],
  ['C14 contract: a result without the correlation nonce is accepted', SC, "if (typeof message !== 'string' || !message.includes(exp.nonce)) bad('correlation-nonce-missing')", ''],
  ['C15 contract: fake-agent evidence is accepted as real', SC, "if (evidenceClass === 'fake-agent' && exp.allowFakeEvidence !== true) bad('fake-agent-evidence-not-allowed')", ''],
  ['C16 contract: mixed adapter classes are accepted', SC, "if (evidenceClass === 'mixed') bad('mixed-adapter-classes')", ''],
  ['C17 contract: a partial run is acceptable evidence', SC, "const accepted = outcome === 'completed' && reasons.length === 0", "const accepted = (outcome === 'completed' || outcome === 'partial') && reasons.length === 0"],
  ['C18 contract: a completed run with unfinished agents is accepted', SC, "bad('completed-run-with-unfinished-agents'); outcome = 'evidence-invalid'", "outcome = 'completed'"],
  ['C19 contract: an unapproved product version is accepted', SC, "else if (!required.productVersions.includes(d.productVersion)) problems.push('product-version-not-approved:' + clip(d.productVersion, 20))", ''],
  ['C20 contract: a missing product version (direct transport) is accepted', SC, "if (typeof d.productVersion !== 'string') problems.push('product-version-missing-not-from-broker')", ''],
  ['C21 contract: an export over the canonical limit is accepted', SC, "if (exp.rawBytes !== undefined && exp.rawBytes > LIMITS.canonicalExportBytes) bad('export-over-canonical-limit')", ''],
  ['C22 contract: a pre-execution failure is judged on its absent agents', SC, "const preExecution = run.status === 'failed' && agentRuns.length === 0", "const preExecution = false"],
  // ── scope ──
  ['S1 scope: node_modules is not excluded from the import view', SS, "new Set(['node_modules', '.git',", "new Set(['.git',"],
  ['S2 scope: a deleted file can be targeted', SS, "let paths = [...new Set([...changedNow, ...modeChangedImported, ...impacted])].sort(byteCompare)", "let paths = [...new Set([...changedNow, ...modeChangedImported, ...impacted, ...deletedImported])].sort(byteCompare)"],
  ['S3 scope: a shared interface is not recognized by fan-in', SS, ">= cfg.sharedInterfaceFanIn ||", ">= 99999 ||"],
  ['S4 scope: importers of a deleted file are not impacted', SS, "for (const gone of deletedImported) for (const i of importersOf(prevGraph, gone))", "for (const gone of []) for (const i of importersOf(prevGraph, gone))"],
  ['S5 scope: the 100-path limit is not enforced', SS, "else unsafe.push('scope-over-path-limit')", "else void 0"],
  ['S6 scope: an excluded path passes path validation', SS, "if (excludedFromImport(p, imported.files.has(p) ? imported.files.get(p).type : 'directory')) return 'excluded-from-import'", ''],
  ['S7 scope: an ambiguous rename is treated as a rename', SS, "if (from && from.length === 1 && to.length === 1)", "if (from && to.length >= 1)"],
  ['S8 scope: every symlink hashes as internal', SS, "const scope = resolveLink(rel, e.target, imported) ? 'internal' : 'broken'", "const scope = 'internal'"],
  ['S9 scope: a missing path passes validation', SS, "if (!imported.files.has(p) && !imported.dirs.has(p)) return 'not-in-snapshot'", ''],
  ['S10 scope: a changed build/dependency config does not escalate', SS, "if (buildConfig.length) unsafe.push('build-or-dependency-config-changed')", ''],
  // ── policy ──
  ['P1 policy: a risk marker does not stop the deterministic exemption', SP, "if (risk.markers.length) reasonsNotSmall.push('risk:' + risk.markers.join(','))", ''],
  ['P2 policy: an unknown diff may be exempt', SP, "if (!diff.known) reasonsNotSmall.push('diff-unknown')", ''],
  ['P3 policy: an unsafe scope does not escalate Targeted to Full', SP, "else for (const u of scope.unsafe || []) { profile = raise(profile, 'full-fast'); escalations.push(u) }", 'else void 0'],
  ['P4 policy: a high-risk later task stays Targeted', SP, "if (highRisk.length) { profile = raise(profile, 'full-fast'); escalations.push('high-risk:'", "if (false) { profile = raise(profile, 'full-fast'); escalations.push('high-risk:'"],
  ['P5 policy: the final profile does not need authoritative completion', SP, "if (!(input.position.completionAuthoritative === true)) {", "if (false) {"],
  ['P6 policy: a strategy field is accepted as input', SP, "if (/strateg|executor|router/i.test(key)) throw", "if (false) throw"],
  ['P7 policy: the first task of a feature is not Full', SP, "return done('full-fast')\n  }\n  if (kind === 'feature-subsequent') {", "return done('targeted-fast')\n  }\n  if (kind === 'feature-subsequent') {"],
  ['P8 policy: cross-module changes do not escalate', SP, "if (crossModule) { profile = raise(profile, 'full-fast'); escalations.push('cross-module:'", "if (false) { profile = raise(profile, 'full-fast'); escalations.push('cross-module:'"],
  // ── CLI adapter ──
  ['K1 cli: SENTRY_ variables reach the child', SK, "for (const k of ENV_ALLOW) if (typeof base[k] === 'string') env[k] = base[k]", "for (const k of ENV_ALLOW) if (typeof base[k] === 'string') env[k] = base[k]\n  for (const k of Object.keys(base)) if (/^SENTRY_/.test(k)) env[k] = base[k]"],
  ['K2 cli: the child is started through a shell', SK, "shell: false, detached", "shell: true, detached"],
  ['K3 cli: retest is expressible', SK, "'agents', 'nonce', 'timeoutMs', 'note'])", "'agents', 'nonce', 'timeoutMs', 'note', 'retest'])"],
  ['K4 cli: a comma in a target path is allowed', SK, "!/[,\\0\\\\\\n\\r]/.test(p)", "!/[\\0\\\\\\n\\r]/.test(p)"],
  ['K5 cli: the executable name is not allowlisted', SK, "if (!names.includes(base)) throw", "if (false) throw"],
  ['K6 cli: a run start without an explicit revision', SK, "'--revision', revisionId(o.revisionId), ", ''],
  ['K7 cli: the output bound does not mark the result too large', SK, "if (bytes > maxOutputBytes) { truncated = true; signalGroup('SIGKILL'); return }", "if (bytes > maxOutputBytes) { signalGroup('SIGKILL'); return }"],
  // ── ledger ──
  ['L1 ledger: two holders may own the lease', SL, "need(!s.lease || s.lease.holder === r.holder, 'the project lease is held by another holder')", "need(true, 'x')"],
  ['L2 ledger: an unresolved effect does not block the next effect', SL, "if (r.kind !== 'run-cancel') need(open.length === 0,", "if (r.kind !== 'run-cancel') need(true,"],
  ['L3 ledger: a project update may overlap an active run', SL, "need(!Object.values(s.runs).some((x) => !TERMINAL.includes(x.status)), 'a project update never overlaps an active Sentry run')", "need(true, 'x')"],
  ['L4 ledger: a run is registered without a succeeded run-start', SL, "need(e && e.kind === 'run-start' && e.attemptKey === a.key && (e.state === 'succeeded'), 'a run is registered only for a succeeded run-start of this attempt')", "need(true, 'x')"],
  ['L5 ledger: the final QA is planned before the feature is completed', SL, "if (r.positionKind === 'feature-final') { need(s.completed, 'the final QA needs the feature to be completed first');", "if (r.positionKind === 'feature-final') { need(true, 'x');"],
  ['L6 ledger: a feature is completed by any authority', SL, "need(r.authority && TRUSTED_AUTHORITY.includes(r.authority.kind), 'the feature is completed only by a trusted authority, never by a claim')", "need(true, 'x')"],
  ['L7 ledger: a candidate is accepted without a usable verification', SL, "need(a.conclusion && ACCEPTABLE.includes(a.conclusion.disposition), 'a candidate is accepted only after a usable verification')", "need(true, 'x')"],
  ['L8 ledger: a candidate is accepted without the N03 verdict', SL, "need(r.n03 && r.n03.outcome === 'passed', 'acceptance needs the N03 verdict')", "need(true, 'x')"],
  ['L9 ledger: a hash-mismatched revision binds the attempt', SL, "if (matches) a.revisionId = r.revisionId", "a.revisionId = r.revisionId"],
  ['L10 ledger: writes ignore the host ownership fence', SL, "if (!fence.held()) throw new LedgerError('NOT_OWNER', 'the host no longer holds the installation lock')", ""],
  ['L11 ledger: the hash chain is not verified on replay', SL, "r.prev !== prev || r.hash !== recordHash(r)", "r.prev !== prev"],
  ['L12 ledger: an operator resolution needs no named operator', SL, "if (r.by.kind === 'operator') need(typeof r.by.operatorId === 'string' && r.by.operatorId, 'an operator resolution names the operator')", ""],
  ['L13 ledger: a reuse of a hash-mismatched revision is allowed', SL, "need(s.revisions[r.revisionId] && s.revisions[r.revisionId].hashMatches !== false, 'unknown or hash-mismatched revision')", "need(s.revisions[r.revisionId], 'x')"],
  // ── verifier ──
  ['V1 verifier: capabilities are not enforced', SV, "if (!verdict.ok) return fail('CAPABILITY_MISMATCH'", "if (false) return fail('CAPABILITY_MISMATCH'"],
  ['V2 verifier: the runtime configuration is not required to be verifiable', SV, "if (!runtimeProbe) return fail('RUNTIME_CONFIG_UNVERIFIED'", "if (!runtimeProbe) return ok({ runtime: 'unchecked' }) || fail('RUNTIME_CONFIG_UNVERIFIED'"],
  ['V3 verifier: SENTRY_IMPORT_INCLUDE_ALL=1 is accepted', SV, "if (!probe || !['unset', '0'].includes(String(probe.includeAllImport))) return fail('RUNTIME_CONFIG_INCOMPATIBLE'", "if (false) return fail('RUNTIME_CONFIG_INCOMPATIBLE'"],
  ['V4 verifier: a revision with a different hash is reused', SV, "if (current && current.hashMatches !== false && current.expectedHash === material.expectedHash) {", "if (current && current.hashMatches !== false) {"],
  ['V5 verifier: a hash mismatch still starts a run', SV, "if (!matches) return fail('REVISION_HASH_MISMATCH'", "if (false) return fail('REVISION_HASH_MISMATCH'"],
  ['V6 verifier: a change made outside Nexus is not detected', SV, "if (v.currentRevisionId && obs.currentRevisionId !== v.currentRevisionId) {", "if (false) {"],
  ['V7 verifier: unrecorded Sentry revisions are adopted', SV, "if (stray.length) {", "if (false) {"],
  ['V8 verifier: an invalid targeted scope is started', SV, "if (!paths.length || problems.length) return fail('INVALID_TARGET_SCOPE'", "if (false) return fail('INVALID_TARGET_SCOPE'"],
  ['V9 verifier: an update is issued while a Sentry run is active', SV, "if ((rl.data.runs || []).some((r) => !C.TERMINAL_RUN.includes(r.status))) return fail('SENTRY_BUSY', 'a Sentry run is active: a project update never overlaps it'", "if (false) return fail('SENTRY_BUSY', 'x'"],
  ['V10 verifier: an unobservable absence of a run proves the start did not happen', SV, "return { verdict: 'unknown', facts: { reason: e.kind === 'run-start' ? 'no-matching-run-observed-absence-is-not-proof' : 'not-observable' } }", "return { verdict: 'not-done', facts: { reason: 'absence-taken-as-proof' } }"],
  ['V11 verifier: several runs carrying the nonce are adopted', SV, "if (matched.length === 1 && !matched[0].unreadable) return { verdict: 'done'", "if (matched.length >= 1 && !matched[0].unreadable) return { verdict: 'done'"],
  ['V12 verifier: a new run without the nonce is ignored', SV, "if (fresh.length > 0) return { verdict: 'unknown', facts: { reason: 'new-runs-without-the-nonce'", "if (false) return { verdict: 'unknown', facts: { reason: 'new-runs-without-the-nonce'"],
  ['V13 verifier: several new revisions are adopted', SV, "if (fresh.length === 1 && state === 'ready') {", "if (fresh.length >= 1 && state === 'ready') {"],
  ['V14 verifier: a project that is not quiescent counts as an update that did not commit', SV, "if (fresh.length === 0 && state === 'ready') {", "if (fresh.length === 0) {"],
  ['V15 verifier: an unobservable Sentry marks a hold', SV, "if (obs.verdict === 'unobservable') return { resolved: false, verdict: 'unobservable', deferred: true, facts: obs.facts }", ""],
  ['V16 verifier: the task journal hold is not respected after an uncertain effect', SV, "const pausedForJournal = (a, what, extra) => (journal && a.taskId && journal.taskState(a.taskId) === 'held' ?", "const pausedForJournal = (a, what, extra) => (false ?"],
  ['V17 verifier: the result nonce of the run is not checked', SV, "if (e && e.nonce) { const m =", "if (false) { const m ="],
  ['V18 verifier: recovery starts attempts that were never in flight', SV, "if (!inFlight) continue", ""],
  ['V19 verifier: a lease of a previous generation is taken over with an unresolved effect', SV, "if (v.unresolvedEffects.length) return { ok: false, result: fail(v.lease.gen", "if (false) return { ok: false, result: fail(v.lease.gen"],
  ['V20 verifier: a feature is completed by any authority', SV, "if (!authority || !['operator', 'controller'].includes(authority.kind)) return fail('UNTRUSTED_AUTHORITY'", "if (false) return fail('UNTRUSTED_AUTHORITY'"],
  ['V21 verifier: the final QA runs before the feature is completed', SV, "if (!v.completed) return fail('FEATURE_NOT_COMPLETED'", "if (false) return fail('FEATURE_NOT_COMPLETED'"],
  ['V22 verifier: the diff baseline is the last imported revision, not the last accepted candidate', SV, "baseline = v.baseline.candidate", "baseline = v.revisions[v.currentRevisionId].candidate"],
  ['V23 verifier: the task journal may refuse and Sentry is called anyway', SV, "const refused = journalRefuses(a)\n      if (refused) return fail(", "const refused = null\n      if (refused) return fail("],
  ['V24 verifier: a project already bound to another feature is adopted', SV, "if (owner && owner !== featureId) { ledger.append(featureId, 'hold_marked', { attemptKey: a.key, reason: 'sentry-project-bound-to-another-feature' })", "if (false) { ledger.append(featureId, 'hold_marked', { attemptKey: a.key, reason: 'sentry-project-bound-to-another-feature' })"],
  ['V25 verifier: the development readiness skip needs no fake evidence', SV, "if (skipAgentReadiness && !allowFakeEvidence) throw", "if (false) throw"],
  // V26 (startRun's own hashMatches check) is defense in depth: the ledger reducer already refuses to bind an attempt to a hash-mismatched revision (L9), so the branch is unreachable and a mutant there is equivalent by invariant.
  // ── integration with the Controller ──
  ['I1 integration: a task whose N03 verification did not pass is verified by Sentry', SI, "if (!plan || !plan.verdict || plan.verdict.outcome !== 'passed' || plan.snapshotDigest !== attempt.candidate.identity.snapshotDigest) return", "if (false) return"],
  ['I2 integration: the Foundation never asks the Sentry hold hook', F, "String(effect && effect.kind).startsWith('sentry-') ?", "false ?"],
  ['I3 integration: the Lima probe treats an empty value as unset', SI, "return { includeAllImport: m ? (m[1] === '' ? 'unknown' : m[1].slice(0, 12)) : 'unknown', via: 'limactl' }", "return { includeAllImport: m ? (m[1] === '' ? 'unset' : m[1].slice(0, 12)) : 'unknown', via: 'limactl' }"],
]
// a mutation must never outlive the process: restore on normal exit, on SIGINT/SIGTERM and on a crash
let applied = null
const restore = () => { if (applied) { try { fs.writeFileSync(applied.path, applied.original) } catch { /* nothing more to do */ } applied = null } }
process.on('exit', restore); for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restore(); process.exit(130) }); process.on('uncaughtException', (e) => { restore(); console.error(e); process.exit(1) })
let escaped = 0; let missing = 0; let caughtCount = 0
const only = process.argv[2] ? new RegExp(process.argv[2]) : null
for (const [name, file, from, to] of M) {
  if (only && !only.test(name)) continue
  const p = path.join(root, file); const original = fs.readFileSync(p, 'utf8')
  if (!original.includes(from)) { console.log('ANCHOR MISSING: ' + name); missing += 1; continue }
  applied = { path: p, original }
  fs.writeFileSync(p, original.replace(from, to))
  const caught = []
  try { for (const s of SUITES) { const r = cp.spawnSync(process.execPath, [path.join(root, s)], { cwd: root, encoding: 'utf8', timeout: 300000 }); if (r.status !== 0) { caught.push(path.basename(s)); break } } } finally { fs.writeFileSync(p, original); applied = null }
  if (caught.length) { caughtCount += 1; console.log('CAUGHT  ' + name + '  by ' + caught.join(',')) } else { escaped += 1; console.log('ESCAPED ' + name) }
}
console.log('mutants caught: ' + caughtCount + ', escaped: ' + escaped + ', stale anchors: ' + missing)
process.exit(escaped === 0 && missing === 0 ? 0 : 1)
