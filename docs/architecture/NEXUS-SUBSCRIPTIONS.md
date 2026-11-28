# Nexus subscriptions: ChatGPT and Claude

2026-11-28. Branch `work/nova-subscriptions`, from `faded7a4` (the verified Nova line). Pinned DSH `0.2.2-rc.1`, which ships `@earendil-works/pi-ai` `1.5.0` (MIT).

## 1. Decision

| Subscription | Decision | Why |
| --- | --- | --- |
| **ChatGPT** | **Supported** through OpenAI's official *Sign in with ChatGPT* route for open-source, locally hosted apps | Already implemented in the pinned `pi-ai` library. DSH only withholds it because it supplies no installation ID. |
| **Claude Pro/Max** | **Not supported** | Anthropic does not allow third-party products to offer Claude sign-in or to use Pro/Max limits for their own requests without prior approval. |

No third-party plugin is installed.

## 2. What the providers allow

Read on 2026-11-28 from the providers' own pages. These are readings, not legal advice.

**Anthropic**
- [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance): third-party developers may not offer Claude.ai login in their apps, route requests through Free, Pro or Max credentials for their users, or collect or intermediate those credentials. A user signing in to the **unmodified Claude Code binary** for themselves is fine.
- [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview): without prior approval, third parties may not offer claude.ai login or rate limits in products, including products built on the Agent SDK. Developers should use API keys.
- [Usage credits article](https://support.claude.com/en/articles/12429409-): third-party tools that try to route their traffic against subscription limits are prohibited, and this may be enforced.
- [Consumer terms](https://www.anthropic.com/legal/consumer-terms) 3.7: automated access is prohibited except with an API key or where Anthropic explicitly permits it.
- **Silent:** no page rules on a local tool that only runs the user's own `claude -p`. The rules above still cover sending another agent's requests against the plan, which is what both Claude plugins do.

**OpenAI**
- [Sign in with ChatGPT for open-source apps](https://developers.openai.com/siwc/token-sharing-open-source): an open-source, locally hosted app may ask to use the user's plan for Responses API requests. It registers itself at the user's first sign-in, with no client secret or partner key. Paid or remotely hosted apps must apply first.
- [Help Center](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites): launched with a limited set of partners; "supported open-source tools" are open to all users, without a definition of "supported".
- Reusing Codex's app ID, Codex's saved sign-in or `chatgpt.com/backend-api` appears in **no** documented route.

> **Open eligibility point for the owner.** The Nexus repository is public but has **no licence file**, so it is not formally open source. OpenAI's route is described for open-source apps. Before connecting a real account, add an open-source licence (your choice) or apply through OpenAI's interest form. I added no licence.

## 3. Integrations inspected

Source read only. Nothing was installed or run.

| Integration | Subscriptions and sign-in | Fits DSH `0.2.2-rc.1` and Nova | Verdict |
| --- | --- | --- | --- |
| [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions) (MIT, active) | ChatGPT, Claude, Grok and more. Own OAuth and own token file. | Ordinary DSH adapter | **Rejected.** Uses Codex's and Claude Code's app IDs, sends `originator: codex_cli_rs` and a `claude-cli` user agent with the "You are Claude Code" identity, calls `chatgpt.com/backend-api`, and reads Claude Code's saved credentials. That is client impersonation and credential reuse. |
| [manojlds/dsh-claude-code](https://github.com/manojlds/dsh-claude-code) (MIT, one commit) | Claude through the local Claude Code login | Built for `rc.1`; reuses DSH's own adapter, so no second agent engine; refuses API-key variables; reads no credentials | **Rejected on terms only.** It sends DSH's requests through `claude -p` against the Pro/Max limits. This is the best candidate if Anthropic approves Nexus. |
| [jaco-tech/dsh-llm-claude-bridge](https://github.com/jaco-tech/dsh-llm-claude-bridge) (MIT) | Claude through the Agent SDK | Declares DSH `0.1.x` only; runs the SDK with `bypassPermissions` and keeps its own session history | **Rejected:** incompatible, and the same terms problem. |
| [1606835963aa/dsh-chatgpt-sign-in](https://github.com/1606835963aa/dsh-chatgpt-sign-in) (new) | ChatGPT, official route, own OAuth code | Needs DSH `0.2.2-rc.5` or later | **Rejected:** wrong DSH version; **non-commercial licence**. |
| DSH `0.2.2-rc.5` and `0.2.3-alpha.3` | | | Both still withhold ChatGPT sign-in (`UNSERVED_OAUTH`). Upgrading would not help. |
| DSH `dsh-subagent-codex` (shipped) | Codex App Server | Runs Codex as a separate one-shot agent | Not used: a second agent engine. |
| `pi-ai` `openai-codex` provider (shipped; DSH offers its sign-in) | Codex app ID, `chatgpt.com/backend-api` | Ordinary DSH adapter | Not used: not a documented third-party route. Nexus declares no route for it. |

**Selected:** the `openai` provider and its `Sign in with ChatGPT` method in the pinned `pi-ai`. It signs in at `auth.openai.com`, sends requests to `api.openai.com/v1/responses` through DSH's ordinary adapter, and refreshes its own tokens. Nexus adds what DSH leaves out: an installation ID, its own app name (`Nexus`), the buttons, and a billing guard. DSH's credential service stores the grant.

## 4. What was built

| Part | Behaviour |
| --- | --- |
| Route (`config/settings.yaml`) | A managed `openai` route, **ChatGPT subscription**, with no key and no endpoint. Existing installs get it on upgrade. A user's own `openai` route is never overwritten. |
| `config/nexus/chatgpt-subscription.cjs` | Connect, cancel, paste-address, disconnect and status; installation ID; account model list (`GET /v1/models`, not inference). Sign-in, refresh and requests are `pi-ai`'s. |
| Settings, **Subscriptions** | ChatGPT: *Continue with ChatGPT*, state, a link only to `auth.openai.com`, Refresh models, Disconnect, sign in again. Claude: "Not available", with the reason and no button. DSH has no screen for this, so nothing is duplicated. |
| **Billing guard** | `pi-ai` alone uses an ambient `OPENAI_API_KEY` when no sign-in is stored. The guard refuses the route before anything is sent unless a ChatGPT grant with plan permission is stored. It refuses while not ready. It leaves alone a route to which you gave your own `apiKeyEnv`. |
| Model Registry | ChatGPT models appear only while signed in, narrowed to the account's list when that list is readable. No model name is written into Nova. Models that cannot send tools are refused **as workers only**. Development mode still labels them Unverified. |

Credentials stay in DSH's credential file (readable by your user only). No settings reply, state file or log line carries a token. Pins, guards, reasoning levels and explicit failure are unchanged; nothing is substituted.

## 5. Compatibility

"Shown offline" means the real library or the real app, against a simulated OpenAI. **No real ChatGPT request has been made.**

| Capability | Status |
| --- | --- |
| DSH catalog (`listProviders`, `listModels`, `resolveModelInfo`) | Shown offline |
| File and shell tools, structured calls and results, multi-turn | Shown offline on GPT-6 Sol: a Nova worker called tools, changed a file and was accepted. Tools travel as `additional_tools`, the form OpenAI requires. |
| Older models (for example GPT-5.5) | `pi-ai` sends their tools at top level, which this route does not accept. Refused as workers. |
| Controller calls (reviewer; same path for orchestrator and classifier) | Reviewer shown offline. Orchestrator and classifier were selected and saved, not called. |
| Streaming, cancellation | DSH's ordinary adapter. Streaming shown offline; **cancelling a ChatGPT request was not exercised**. |
| Reasoning effort | Sent (`low`, `medium`). OpenAI's pages **do not document** whether this route accepts it. The session-title request sends `none`. |
| Reasoning summaries | Requested (`summary: auto`); not documented for this route; not shown. |
| **Output limit** | **Not sent.** OpenAI refuses `max_output_tokens` on this route. Nova's output limits do not cap ChatGPT replies. |
| Complex and Parallel on ChatGPT | Selectable and saved; **no task of either was run**. |

## 6. Evidence and tests

- `tests/NexusSubscriptions.Tests.cjs`, 9 groups: the library's **real** sign-in (PKCE, state, loopback callback), refresh and request building against a simulated OpenAI; the **real** chat host plugin's guard; the real catalog and settings modules; the upgrade script. Targeted mutants: **11 of 11 caught** (two survived the first version and the tests were strengthened).
- Real app on an isolated host ([screenshots and request log](evidence/nexus-subscriptions/)), with a fake paid `OPENAI_API_KEY` in its environment: connect from Settings → 3 account models → choose GPT-6 Sol as Simple worker and reviewer → Nova task accepted → restart keeps sign-in and routes → Disconnect → Model Registry names the routes invalid → next task refused. Five model requests, all with the simulated grant, none with an output limit, top-level tools or system-role item. **The paid key was never sent**; nothing was sent after Disconnect. Sentry was simulated.
- Not shown in the real app: an already running task at the moment of Disconnect. The unit test shows its pinned route is kept and its next request refused.

### Regressions (2026-11-28, on `a1413948` and `3c6d86a4`)

| Suites | Result |
| --- | --- |
| Nexus (74 and the new one) | **75/75** |
| Real-host, on a root built from this branch | **17/17** |
| 70 related older suites | 52 pass. On `faded7a4`: 51; the difference is `RegistryR62Shadow`, below. The other 18 fail on both. |
| PowerShell | 28 of 46, the same on both |

Three Registry suites (`R6.3.1`, `R6.5`, `R7.0`) require committed protected trees; they failed before the commit and pass after it. `RegistryR62Shadow` failed on `faded7a4` only from a long checkout path: a check I wrote in `ec12b6fc` read a clipped error. `3c6d86a4` fixes the test; it passes from both paths.

## 7. Connecting your account

1. Read the eligibility point in §2.
2. Open the login host (it can sign in and list models; **it blocks every model request**).

   ```bash
   open "$(grep -o 'http://127.0.0.1:3093/?token=[A-Za-z0-9_-]*' ~/Nexus-Nova-DevHost-chatgpt/dsh.out.log | tail -1)"
   ```

   Only two requests can leave it: the token endpoint on `auth.openai.com` and `GET api.openai.com/v1/models` ([the allowlist](evidence/nexus-subscriptions/login-host-allowlist.cjs), checked offline on 11 requests). Outbound attempts are logged by method, host and path in `~/Nexus-Nova-DevHost-chatgpt/network.jsonl`. Your own browser opens OpenAI's pages as usual. Stop it with `~/Nexus-Nova-DevHost-chatgpt/stop.sh`.

3. Settings → Subscriptions → **Continue with ChatGPT** → **Open the ChatGPT sign-in page**.
4. Sign in on `auth.openai.com`. Check that the app is named **Nexus**, and allow plan usage.
5. The browser returns to `127.0.0.1:1455`. If that page does not load, paste its address into Nexus. Port 1455 must be free; an unfinished Codex CLI sign-in uses it too.
6. Disconnect in Nexus removes the local sign-in. To remove Nexus from your account, use ChatGPT → Settings → Security and login → Login connections.

### Proposed smoke test (needs your approval; not run)

**ChatGPT:** one Simple task on a three-file repository: the smallest GPT-6 model your account lists, at `low`, as worker and reviewer; simulated Sentry; one run, no retry. It checks that OpenAI accepts the tools and the reasoning field, returns usage, and calls only the chosen model. Expect about six requests and **about 30,000 tokens**, mostly Nova's tool list repeated (the equivalent OpenCode Go run used 29,542). Because this route accepts no output limit, a hard cap needs the client-side stop used for that run; it cannot cut off the reply in progress.

**Claude:** none, because there is no permitted route.

## 8. Benchmark readiness

"Unavailable" is not zero.

| Measurement | ChatGPT plan route | Notes |
| --- | --- | --- |
| Input tokens | **Expected, unconfirmed** | `pi-ai` reads the usage object; OpenAI's pages for this route do not document one. Reported without cached input. |
| Cached input tokens | **Expected, unconfirmed** | `input_tokens_details.cached_tokens`, kept separate. Parsed correctly from a simulated reply. |
| Output tokens | **Expected, unconfirmed** | |
| Reasoning tokens | **Expected, unconfirmed** | `output_tokens_details.reasoning_tokens` |
| Execution time | Available | Measured on this machine (session log, Controller journal). The provider reports none. |
| Rate limits | **Unavailable** in advance | No headers or reset time documented. A reached limit is HTTP 429 `subscription_sharing_usage_limit_exceeded`. |
| Plan usage consumed | **Unavailable to Nexus** | Shown to you in ChatGPT → Settings → Usage, per app. |
| Cost | **Unavailable** | Nova records cost as unknown. A figure computed from the library's price table is API list price, not your plan's charge; do not use it. |

For comparisons, take tokens from the DSH session log or the provider's reply, **not the Nova journal**: on OpenCode Go it left cached input out of worker calls (8,945 against 30,788). Upstream DSH records the same session log. Claude Code's own reported usage is a separate source, so compare like fields only.

## 9. Limitations

1. No real ChatGPT inference. Whether OpenAI accepts every field Nexus sends is open until the smoke test.
2. Eligibility: no licence file in the public repository (§2). OpenAI also calls the programme a preview.
3. Claude subscriptions are not supported.
4. No output cap on ChatGPT requests.
5. DSH's own model picker (Normal Engineering) lists `openai` models even when signed out. Using one fails with the guard's message.
6. If the account list cannot be read, every ChatGPT model DSH knows is offered, and one your plan lacks fails when used.
7. The `openai` route now means your ChatGPT plan. To use an OpenAI API key, give that route your own `apiKeyEnv`.
8. Issue #41 is not addressed. Sentry's own agents and credentials are unchanged.
