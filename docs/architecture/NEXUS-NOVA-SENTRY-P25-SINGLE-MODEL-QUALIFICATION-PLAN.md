# Nexus Nova × Sentry — P2.5 Single-Model Qualification Plan (OpenCode Go · Muse Spark 1.3 Contributor)

Status: **PROPOSED. Nothing has been approved. No inference request has been made. Nothing was pushed or merged.**
This plan **supersedes** `NEXUS-NOVA-SENTRY-P25-QUALIFICATION-PLAN.md` (multi-provider, multi-agent, USD 25, digest `bdbd6a11687ebe30`). That document, its plan file (`campaign-plan.multi-agent.v1.json`) and its dry-run evidence are kept as history; **its approval digest is void** and the runner refuses it by name.

| | |
|---|---|
| Plan file / digest | `tests/fixtures/sentry-qualification/campaign-plan.json` / `c580a11a5643c566` (changes whenever the plan changes) |
| Nexus baseline (frozen) | `777b2ad8` |
| Sentry runtime (audited, **unmodified**) | `c054f1a`, Sentry 2.0.1, Lima only (`nexus-a1-linux`); Native VZ stays postponed |
| Branch | `work/nova-sentry-p25-qualification-prep` (local) |

## 0b. Owner spending authorization (2026-11-21) — supersedes the USD 2.00 ceiling

The owner authorized consumption of **up to 100% of the available OpenCode Go subscription allowance** for this bounded campaign. The proposed USD 2.00 / USD 0.25 ceilings are **no longer the owner's maximum**; the local USD figures are now **anomaly tripwires** (campaign 8, run 1, stage caps 1 / 1 / 2 / 4) wide enough that the token and run caps always bind first (a run at its token cap costs at most USD 0.12 at the owner's prices). Preserved unchanged: run counts (8), token caps (600k per run, 3M campaign), timeouts, the repair bounds, recovery behaviour, one stage per go, no retries, no fallback. Conditions recorded in the plan (`ownerAuthorization`): **Extra Usage must not be enabled or incurred and is verified OFF**; account eligibility, Contributor availability and training/privacy consent are **verified in the console, not assumed**; stop on quota exhaustion, provider refusal, ambiguous execution or a failed gate; never repeat a failed or uncertain paid execution automatically; synthetic projects only. The owner wrote "S0–S6"; the active plan has **S0–S3** (the superseded S4 is multi-agent, S5 became S3, S6 runs as the dry-run-only DRILLS): none is invented. The owner's message is the approval of this plan version; the authorization does not attest to console settings that were not verified. The plan digest is therefore new (see the report).

## 0. What this qualification claims — and what it does not

It is a **single-model integration evaluation.** Nexus and Sentry use the *same* model, so their results are **not model-independent**; agreement between them is never reported as independent agreement, and nothing here is multi-agent evidence. What it can show: the integration is safe and works end to end with one real model. What decides whether a defect is real and whether it was fixed is the **independent deterministic acceptance tests**, never either model.

Preserved process and evidence isolation (unchanged from P2, re-asserted by the tests): Sentry receives the *frozen candidate*, not Nexus's reasoning; Nexus cannot change Sentry's findings; the Controller owns triage and repair authorization; Sentry's result is revision-bound; **a clean retest never replaces the mandatory final QA**; and the repair controller's bounds (one cycle, three external scans in this campaign) are enforced by the ledger, not by the model.

## 1. Exact model routing

| Side | Component | Route |
|---|---|---|
| **Nexus** | Nova Simple task (worker **and** reviewer) on the real DSH host | provider `opencode-go`, model `muse-spark-1.3-contributor`, OpenAI **Responses** transport, base `https://opencode.ai/zen/go/v1` |
| Nexus | planning / classification / orchestration / titles | **none**: Simple has no orchestrator, and the host catalog contains this one model only. The router/Complex/Parallel strategies are not part of this campaign |
| **Sentry** | exactly **one** QA agent: stack `stack_opencode_main` | harness OpenCode (installed 1.18.32), provider `opencode-go`, effective model id `opencode-go/muse-spark-1.3-contributor`, reasoning variant `low` |
| Both | fallback | **none**. An error, quota refusal, refusal or timeout fails the operation and is reported. No retry, no other model |

Verification of what each runtime actually selects (not configuration names):
- **Sentry**: the runner reads the runtime identity Sentry records for every agent run (`provider`, `modelId`) and the shared ledger treats anything other than `opencode-go/muse-spark-1.3-contributor` as a *violation that stops the campaign*. A second QA agent is also a violation.
- **Nexus**: every model permit's provider/model is read from the task journal (`modelCalls`), and the model the provider *reports* in each response is compared with the model requested (Nova's own N02 `model-identity-mismatch` rule already settles such a response as untrusted; the ledger turns it into a stop).
- **Auxiliary requests**: OpenCode's own title request used the same model in the wire probe; no other model is configured in either runtime, so none can be selected.

## 2. OpenCode Go API compatibility (verified without a provider)

Provider-side facts come from the provider's own model listing (one read-only `GET /models`; no inference) and the public models.dev catalog; behaviour of the harness comes from a **loopback probe** run in the Lima guest with the installed OpenCode, configured exactly as Sentry configures provider `opencode-go`.

| Question | Result |
|---|---|
| Is the model served, and how? | Listed for this key. `recommended_api: responses`; capabilities: tools, reasoning (effort `minimal…xhigh`), structured output; context 1,048,576, output 131,072 |
| Does Sentry's OpenCode harness reach it? | **Yes, with no Sentry change.** Provider `opencode-go` is built in (credential `OPENCODE_API_KEY`, upstream `https://opencode.ai/zen/go/v1`, "opencode-catalog" mode). The probe shows OpenCode resolving the model and sending **`POST /responses`**, `stream: true`, `store: false`, tools present (11), the model `muse-spark-1.3-contributor`, an `Authorization` header (a dummy; Sentry's per-run loopback proxy swaps in the real key), `reasoning.effort` and a session header. The title request uses the same model |
| Tool calling and session tracking | tools reach the wire (11 tools); `x-opencode-session` / project headers are sent. Real tool-call round trips are **not provable without a real call** and are measured by S0/S1 |
| Token accounting | **A real discrepancy, found by the probe.** OpenCode reports `input` *excluding* cached tokens and `output` *excluding* reasoning tokens (`reasoning` is a separate field that Sentry's wire parser drops). With a provider usage of input 1000 (200 cached) / output 100 (60 reasoning), OpenCode reports 800 / 200 cache / 40 / reasoning 60 and Sentry will therefore report **output 40**. The provider bills reasoning as output, so **Sentry's output figure is a lower bound**. Handled without changing Sentry: the shared ledger prices input+cache correctly and multiplies the visible output by an explicit, labelled factor (assumption 4 until reconciled; never below 1). A Sentry-side fix (include reasoning in `outputTokens`) is a **separate work item**, alongside the orphan-run fix |
| Endpoint variants | models.dev lists the model under `https://opencode.ai/inference/go/openai/v1`; Sentry's default upstream and Nexus's tested route is `https://opencode.ai/zen/go/v1`. Nexus has live history on the latter with this model. Whether Sentry's proxy reaches `/zen/go/v1/responses` identically is confirmed only by S0; if S0 fails on routing, that is the one place a minimal, isolated Sentry-side override would be justified |
| Reasoning configuration | Sentry exposes `low|medium|high`; without it OpenCode sends `minimal`. The plan uses `low`: the probe shows `reasoning.effort: low` on every tool-carrying request, while OpenCode's own auxiliary (title) request stays `minimal` — same model, no tools. Nexus keeps the host's armed effort (recorded, not changed) |
| Retries | **OpenCode retries a failing provider request inside a run** (the probe saw 9 requests — 6 main, 3 title — for one prompt answered with a persistent 500). That is outside Nexus's control and is *not* a Nexus/Sentry retry; it is bounded only by the run wall clock and token caps. "No automatic retries" in this plan means none at the Nexus, runner or Sentry-run level; a quota refusal ends the run and is reported |
| Does the old OpenCode catalog know the model? | The offline catalog bundled with 1.18.32 has no `opencode-go` provider at all (only `opencode` with free variants); the harness works anyway because Sentry supplies the provider connection and OpenCode builds the model from it. This is why the loopback probe, not a catalog listing, is the compatibility evidence |

The probe is committed (`tests/lib/OpenCodeGoWireProbe.sh`) and re-run by the preflight (gates `sentry.opencode-reaches-opencode-go-…` and `accounting.opencode-usage-mapping-…`).

## 3. Credentials — readiness without exposure

- **Where**: the owner's approved file is `<Nexus checkout>/.env` (git-ignored). It was located without scanning anything else: it holds **one** variable, `OPENCODE_API_KEY`, **nonempty**. The value was never printed, logged, committed or copied. File mode is `0644`: readable by other local users — advisory only (the owner may `chmod 600`; nothing was changed).
- **How the runner uses it**: only when the owner names that one file (`NEXUS_QUAL_ENV_FILE`). `tests/lib/ApprovedEnv.cjs` parses **only** `OPENCODE_API_KEY` (other lines are ignored without being recorded), returns it to process memory, and its report view carries presence and permissions only. The runner never reads the key from the ambient environment and never writes it.
- **Everything written is redacted** (the results writer strips the value), and a secret-leak scan runs over the results, the ledger files, the broker log and the Nexus host's stderr.

## 4. Lima guest credential-access design

The guest does **not** inherit the host environment (verified: no `*API_KEY|*AUTH_TOKEN|*SECRET` variable exists in the guest). The **supported** path is used and nothing is bypassed or modified:

```
approved env file ─► runner process memory ─► in-memory-keyed (AES-GCM) credential store
   ─► runtime.configure over the runtime's own stdio ─► Sentry runtime PROCESS MEMORY in the guest
   ─► per run: OpenCode gets a DUMMY key; Sentry's loopback proxy adds the real one; the tool shell's environment is stripped of every secret
```
Not on any guest disk, not in argv, not in the disposable data root, not in the operator's installed credentials (the operator's Sentry data is read-only and its before/after digest is checked). The preflight **proves the path with a synthetic marker** through the real push and then searches the guest's `/tmp`, `~/.local`, `~/.cache`, `~/.config`, `/var/tmp` and every `/proc/*/cmdline`, the host argv and the credential store file: the gate is READY only with zero hits. The harness binary is the operator's installed OpenCode used read-only through the supported binary override; the real OpenCode key is never given to that binary directly. For Nexus stages the key goes to the **host child process environment only** (never argv, never a file); the source install's `.credentials.yaml` is deliberately not copied.

## 5. Eligibility and privacy — what is known, what the owner must attest

From the provider's own listing for this model: `training: true`, `zdr: false`, `limited_regions: true`, plus a `monthly_usage` field (go 60 / go-plus 120 / go-teams 65) whose unit is **not documented and is not interpreted**. Consequences: **submitted prompts and completions may be used for training and are retained**; the model is region-limited; so **only synthetic projects may reach it**. Every fixture was written for this plan, has no ArthurLabs source, and is scanned for private material by the preflight; the Nexus host's workspace is a synthetic fixture copy (the host's own platform prompts are Nexus text, not customer code).

None of these can be read with an API key: they are workspace/console conditions. They are therefore **owner attestations** (`NEXUS_QUAL_OWNER_ATTESTATIONS`), recorded as attestations and never reported as verified:
`go-subscription-active`, `model-enabled-in-the-workspace`, `region-eligible`, `training-use-consented`, `workspace-privacy-setting-allows-contributor-models`, `extra-usage-billing-disabled-or-zero-balance`, `usage-limit-set-at-the-provider`.
If any is missing: **OWNER ACTION REQUIRED and no request is dispatched** (the runner refuses; the preflight lists them).

**No defensible effective usage limit exists today without the owner's provider-side setting.** The only hard stop is on the provider's side (Go allowance with Extra Usage off, or a spend limit); the local ledger is *not* one (§6). Until the owner attests it, paid execution stays blocked.

## 6. Campaign, budget and the honesty of the local guard

Four scenarios, **one stage per go**, S0 first:

| Stage | What | Sentry runs | Nexus tasks | Cap (USD est.) |
|---|---|---|---|---|
| **S0** | A. negative control: one real Sentry QA run on a clean synthetic project (Q0) | 1 | 0 | 0.25 |
| S1 | B. one real Sentry QA run on a known synthetic defect (Q2, stale cache across two modules) | 1 | 0 | 0.25 |
| S2 | C. one real Nexus execution/repair task, same model, on Q2 with a manifest-derived brief; N03 = the project's own smoke test; the independent acceptance judges | 0 | 1 | 0.50 |
| S3 | D. the complete loop on Q1 (easy defect): Sentry scan → Controller triage → bounded repair by real Nova → fresh Sentry scan of the new revision → retest → mandatory final Full QA → acceptance | 4 | 1 | 1.00 |
| **Total** | | **6** | **2** | **2.00** |

Multi-provider, multi-agent and comparison scenarios (old S3–S6, Q3/Q4/Q5 fixtures) are **not part of the active plan**; their code, fixtures and the deterministic and fake-agent tests are kept. Additional runs only after the owner reviews the evidence and authorizes them (the plan has **no spare runs**).

| Ceiling | Value |
|---|---|
| Campaign accounting | tripwire USD 8 (**not the owner's cap**: see §0b), **3,000,000 tokens** |
| Per run / per task | tripwire USD 1, **600,000 tokens, 25 min** |
| Runs | 8 in total, shared ledger (Sentry runs and Nexus tasks) |
| First authorization | **S0 only: one run** |
| Retries | **none, ever** |
| Repair cycle (S3) | 1 cycle, 1 attempt per finding, 3 external scans (repair verification, retest, mandatory final QA), 17 requests, 220,000 tokens, 20 min |

At the owner's prices (input $0.10, cached input $0.002, output $0.20 per million) a run at its token cap costs at most $0.12; the USD ceilings are therefore generous relative to the token caps, and the **binding protections are the small token/run caps, one stage per go, no retries and the provider-side allowance**.

**What the local ledger is and is not.** It admits runs (worst case must fit), records provider-reported usage, and accounts unknown figures at the worst case. It is **not an enforced monetary cap**, and **the mid-run guard is NOT claimed to prevent overspending**: whether `run status` carries tokens while a run is active has never been observed with a real agent, and what it would carry would exclude reasoning. S0 records it. The estimate is a **lower bound** (§2); the output factor (assumed 4) is replaced by a measured factor after the owner **reconciles each stage against the provider's own usage page** (`nexus.qual-reconciliation/1`). A stage whose provider-reported cost exceeds its cap stops the campaign.

## 7. What the Nexus and Sentry stages prove — and the limits of the composition

- S2/S3 use the **real** Nexus execution path: the DSH host with Nova Simple, the same model, N02 admission/budget, N03 deterministic verification. Dry runs use the host's **scripted** model and are labelled SYNTHETIC.
- Composition limit: the Sentry ledger/verifier/repair controller run in the qualification runner; the Nova task journal lives in the host process. The P2 suites cover the cross-binding of Sentry holds to N01 task state; this live scenario does not.
- In real mode the runner **never auto-acknowledges** a final-scan finding: acceptance is blocked or granted by the P2 rules, and the outcome is reported.

## 8. Preflight, digest enforcement and readiness

`NexusNovaSentry.Qualification.Preflight.mjs` (read-only toward the provider: no run, no inference; with `NEXUS_QUAL_PROVIDER_LISTING=1` **one** keyed `GET /models`) reports per requested stage. Real mode refuses (exit 3, nothing started) unless: the owner approved **this exact digest** (the old `bdbd6a11687ebe30` is refused by name and any digest change invalidates a stale approval); the approved env file holds `OPENCODE_API_KEY`; all attestations are present; a preflight report **of this plan, READY, for the stage(s) to run**; one stage per go; for any stage after S0, a valid reconciliation of the previous stage within its cap; and, for S2/S3, a prepared Nexus root. Dry-run S0–S3 and the drills run on the real CLI → broker → Lima runtime with fake agents.

## 9. Runbook

```bash
export NEXUS_SENTRY_LIMA=1 SENTRY_B=<built Sentry tree of c054f1a> LIMA_OUT=$PWD/docs/architecture/evidence/sentry-p25-live
export NEXUS_QUAL_ENV_FILE=<the approved .env>    # only OPENCODE_API_KEY is read from it
```
1. Preflight (S0), with the owner's attestations, approval of this digest and the listing flag; it writes `qualification-preflight.json`:
   ```bash
   NEXUS_QUAL_OWNER_ATTESTATIONS=go-subscription-active,model-enabled-in-the-workspace,region-eligible,training-use-consented,workspace-privacy-setting-allows-contributor-models,extra-usage-billing-disabled-or-zero-balance,usage-limit-set-at-the-provider NEXUS_QUALIFICATION_APPROVED=c580a11a5643c566 NEXUS_QUAL_PROVIDER_LISTING=1 QUAL_STAGE=S0 node tests/live/NexusNovaSentry.Qualification.Preflight.mjs
   ```
2. **S0** (a separate, explicit owner go):
   ```bash
   QUAL_MODE=real QUAL_STAGE=S0 NEXUS_QUAL_PREFLIGHT=$LIMA_OUT/qualification-preflight.json caffeinate -s node tests/live/NexusNovaSentry.Qualification.Live.mjs
   ```
3. After a stage: read its report (`qualification-real-<stage>.json`), read the stage's cost on the provider's usage page, write `nexus.qual-reconciliation/1` (`stage`, `planDigest`, `providerReportedUsd`, `source`, `asOf`) and pass it as `NEXUS_QUAL_RECONCILIATIONS` for the next stage. For S2/S3 also `tests/live/prepare-nexus-qual-root.sh <dest>` and `NEXUS_QUAL_NEXUS_ROOT=<dest>`.
4. Dry rehearsal of any stage (fake agents, no credential): omit `QUAL_MODE` (S2/S3 use the scripted host only when `NEXUS_QUAL_NEXUS_ROOT` is set, else a labelled reference fix).

**Orphan-run issue** (separate Sentry-side work item): a run orphaned by a runtime kill stays non-terminal for about 20 s; Nexus holds the task and starts nothing on that project; do not retry inside the window.
**Abort**: Ctrl-C; revoke the key if in doubt; never retry after a partial, failed or uncertain run.

## 10. Risks and limits

- Real tool-calling, session and token behaviour through Sentry's proxy to `opencode.ai/zen/go/v1` is proven only by S0/S1; the wire probe shows what OpenCode sends, not what the provider answers.
- Sentry under-reports reasoning tokens; the cost estimate is a lower bound until reconciled.
- Provider-side conditions are attested, not verified; the training/retention terms make private code ineligible.
- Not covered: Native VZ, the Electron main process/renderer/Keychain, production or mandatory gating, multi-agent or multi-model behaviour, and the Sentry-side orphan-run and reasoning-token fixes.
