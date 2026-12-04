window.__ModuleLoader__.load({
  id: "@nexus/nova-chat",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const jsx = require("react/jsx-runtime");
    const react = require("react");

    // The records are written by the Controller's conversation adapter (config/nexus/nova-conversation.cjs). This plugin only draws them inside the native Chat
    // and links to the native worker sessions: it renders no reasoning or tool call, and decides nothing. The one agent
    // message it shows is the closing text of a worker that changed nothing (as plain text).
    const NODE_SCHEMA = "nexus.nova.chat-node/1";
    const NODE_EVENT = "plugin:nexus-nova/node";
    const NODE_KIND = "nexus-nova";
    const WORKER_SESSION = /^nova_[0-9a-f]{32}$/;
    const WORKER_BLOCK = "Nexus Nova worker session: read-only. Send new requests in the parent conversation.";

    // ── Conversation node definition ────────────────────────────────────
    const dataOf = (event) => (event.type === NODE_EVENT && event.data && event.data.schema === NODE_SCHEMA && typeof event.data.key === "string" ? event.data : null);
    const stateOf = (data) => ({ type: data.type, key: data.key, rev: data.rev, featureId: data.featureId, body: data.body || {} });
    const novaNodeDefinition = {
      kind: NODE_KIND,
      target: "chat",
      match: (event) => {
        const data = dataOf(event);
        return data ? { id: data.runKey + "/" + data.key, role: data.rev === 1 ? "start" : "update" } : null;
      },
      start: (_context, match) => stateOf(match.event.data),
      update: (context, match) => (match.event.data.rev > context.state.rev ? stateOf(match.event.data) : context.state),
      buildViewNode: (context) => (context.start === void 0 || context.state === void 0 ? null : {
        key: context.key, kind: NODE_KIND, id: context.id, target: "chat",
        anchorSeq: context.start.event.seq, location: context.start.location, visibility: "visible", data: context.state
      })
    };

    // ── presentation helpers ────────────────────────────────────────────
    const h = (type, props, ...children) => jsx.jsx(type, { ...(props || {}), children: children.length > 1 ? children.map((c, i) => (react.isValidElement(c) && c.key === null ? react.cloneElement(c, { key: "c" + i }) : c)) : children[0] });
    const label = "var(--dsw-alias-label-primary)";
    const muted = "var(--dsw-alias-label-secondary)";
    const faint = "var(--dsw-alias-label-tertiary)";
    const TONE = {
      ok: "var(--dsw-alias-state-success-primary, #3fb950)",
      bad: "var(--dsw-alias-state-error-primary, #f85149)",
      warn: "var(--dsw-alias-state-warning-primary, #d29922)",
      run: "var(--dsw-alias-brand-primary, #6f6cff)",
      idle: "var(--dsw-alias-label-tertiary)"
    };
    const STYLE = {
      card: { border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 10, padding: "9px 12px", margin: "2px 0", fontSize: 13, lineHeight: 1.5, color: label, minWidth: 0 },
      head: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 },
      dot: (tone) => ({ width: 7, height: 7, borderRadius: "50%", flex: "0 0 auto", background: TONE[tone] || TONE.idle }),
      title: { fontWeight: 600, minWidth: 0, overflowWrap: "anywhere" },
      status: (tone) => ({ marginLeft: "auto", paddingLeft: 8, fontSize: 12, whiteSpace: "nowrap", color: TONE[tone] || faint }),
      line: { color: muted, fontSize: 12.5, marginTop: 4, overflowWrap: "anywhere" },
      reply: { color: label, fontSize: 13, marginTop: 6, padding: "8px 10px", borderRadius: 8, background: "var(--dsw-alias-bg-layer-3)", whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 360, overflowY: "auto" },
      row: { display: "flex", alignItems: "baseline", gap: 8, marginTop: 4, minWidth: 0 },
      grow: { flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" },
      small: { fontSize: 11.5, color: faint, whiteSpace: "nowrap" },
      button: { font: "inherit", fontSize: 12, color: label, background: "transparent", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 7, padding: "1px 9px", cursor: "pointer", whiteSpace: "nowrap" },
      details: { marginTop: 5, fontSize: 12, color: faint },
      summary: { cursor: "pointer", userSelect: "none" },
      field: { font: "inherit", fontSize: 12, color: label, background: "var(--dsw-alias-bg-layer-3)", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 6, padding: "3px 6px" }
    };
    const SEVERITY_TONE = { critical: "bad", high: "bad", medium: "warn", low: "idle", info: "idle" };
    const words = (value) => String(value === null || value === void 0 ? "" : value).replace(/[_-]+/g, " ");
    const capital = (value) => { const text = words(value); return text.charAt(0).toUpperCase() + text.slice(1); };
    const STRATEGY_NAME = { simple: "Simple", complex: "Complex", parallel: "Parallel" };

    function Card({ type, tone, title, status, children, details }) {
      return h("div", { style: STYLE.card, "data-nexus-nova-node": type },
        h("div", { style: STYLE.head }, h("span", { style: STYLE.dot(tone), "aria-hidden": true }), h("span", { style: STYLE.title }, title), status ? h("span", { style: STYLE.status(tone) }, status) : null),
        children || null,
        details && details.length ? h("details", { style: STYLE.details }, h("summary", { style: STYLE.summary }, "Details"), ...details.map((text, i) => h("div", { key: "d" + i, style: { marginTop: 3, overflowWrap: "anywhere" } }, text))) : null);
    }
    const Line = ({ children }) => h("div", { style: STYLE.line }, children);
    const compact = (values) => values.filter(Boolean);

    function FindingRows({ findings, limit = 6 }) {
      const [all, setAll] = react.useState(false);
      const shown = all ? findings : findings.slice(0, limit);
      return h("div", null,
        ...shown.map((f, i) => h("div", { key: f.key || i, style: STYLE.row },
          h("span", { style: { ...STYLE.small, color: TONE[SEVERITY_TONE[f.severity]] || faint, minWidth: 52 } }, f.severity || "unrated"),
          h("span", { style: STYLE.grow }, f.title, f.location ? h("span", { style: { color: faint } }, "  " + f.location) : null, f.run ? h("span", { style: { color: faint } }, "  · run …" + f.run) : null),
          f.state && f.state !== "outstanding" ? h("span", { style: { ...STYLE.small, color: f.state === "resolved-by-retest" ? TONE.ok : faint } }, words(f.state)) : null)),
        findings.length > shown.length ? h("button", { type: "button", style: { ...STYLE.button, marginTop: 4 }, onClick: () => setAll(true) }, "Show " + (findings.length - shown.length) + " more") : null);
    }

    // ── one renderer per node type ──────────────────────────────────────
    function StrategyView({ body }) {
      if (body.state === "refused") return h(Card, { type: "strategy", tone: "bad", title: "Nexus Nova did not start", status: words(body.code).toLowerCase() }, h(Line, null, body.message));
      if (body.state !== "selected") return h(Card, { type: "strategy", tone: "run", title: "Nexus Nova", status: "choosing a strategy…" });
      return h(Card, {
        type: "strategy", tone: "ok", title: "Nexus Nova selected " + (STRATEGY_NAME[body.strategy] || body.strategy), status: body.forced ? "forced for testing" : "automatic",
        details: compact([...(body.rationale || []).slice(1), body.rejected && body.rejected.length ? "Not chosen: " + body.rejected.join(", ") : null, compact([body.stage ? "router stage " + body.stage : null, body.policyVersion]).join(" · "), body.featureId])
      }, body.rationale && body.rationale.length ? h(Line, null, body.rationale[0]) : null);
    }

    const EXECUTION_STATUS = { completed: ["ok", "completed"], failed: ["bad", "failed"], held: ["warn", "held"], "needs-repair": ["warn", "needs repair"], running: ["run", "running"], unknown: ["idle", "unknown"] };
    function ExecutionView({ body, openSession }) {
      const [tone, status] = EXECUTION_STATUS[body.status] || ["idle", words(body.status)];
      const sessions = body.sessions || [];
      return h(Card, {
        type: "execution", tone, title: body.label, status,
        details: compact([...(body.plan || []).map((n) => n.id + (n.title ? ": " + n.title : "") + (n.deps && n.deps.length ? " (after " + n.deps.join(", ") + ")" : "")), body.candidate ? "candidate " + body.candidate : null, body.taskId])
      },
        sessions.length === 0 && body.status === "running" ? h(Line, null, "Preparing the worker session…") : null,
        ...sessions.map((s) => h("div", { key: s.sessionId, style: { ...STYLE.row, alignItems: "center" } },
          h("span", { style: STYLE.grow }, s.label, s.model ? h("span", { style: { color: faint } }, "  " + s.model + (s.reasoningEffort ? " \u00b7 " + s.reasoningEffort : "")) : null),
          h("span", { style: STYLE.small }, words(s.status)),
          h("button", { type: "button", style: STYLE.button, "data-nexus-nova-open": s.sessionId, onClick: () => openSession(s.sessionId) }, "Open session"))),
        body.checks && body.checks.length ? h(Line, null, "Verification: " + body.checks.map((c) => c.checkId + " " + c.verdict).join(" · ")) : null);
    }

    function agentLines(body) { return (body.agents || []).map((a) => "agent " + a.agent + ": " + words(a.status) + (a.model ? " · " + a.model : "") + (a.failure ? " · " + a.failure : "")); }

    function ScanView({ body }) {
      const done = body.status !== "running";
      const findings = body.findings || [];
      const tone = !done ? "run" : body.status === "completed" ? (findings.length ? "warn" : "ok") : "bad";
      const status = !done ? "Sentry run " + words(body.runStatus || "starting") : body.result ? (body.result.accepted ? findings.length + " finding" + (findings.length === 1 ? "" : "s") : "evidence not accepted") : words(body.status);
      return h(Card, {
        type: "scan", tone, title: (body.final ? "Sentry final QA" : "Sentry QA") + (body.profile ? " · " + body.profile : ""), status,
        details: compact([body.runId ? "run " + body.runId : null, compact([body.mode, body.depth]).join(" / "), ...agentLines(body), body.disposition ? "Controller conclusion: " + words(body.disposition) + (body.dispositionReason ? " — " + body.dispositionReason : "") : null, body.revision ? "candidate revision " + body.revision.revisionId + (body.revision.reused ? " (reused)" : "") : null])
      },
        h(Line, null, "QA agents: " + ((body.configuredAgents && body.configuredAgents.length ? body.configuredAgents : (body.agents || []).map((a) => a.agent)).join(", ") || "chosen by the QA profile")),
        !done ? h(Line, null, "Sentry reports progress per run; findings appear when the run finishes.") : null,
        done && body.result && body.result.accepted && !findings.length ? h(Line, null, "No findings in this run.") : null,
        findings.length ? h(FindingRows, { findings }) : null);
    }

    function RepairView({ body }) {
      const tone = body.status === "completed" ? "ok" : body.status === "failed" ? "bad" : "warn";
      return h(Card, {
        type: "repair", tone, title: "Handoff to Nexus · repair iteration " + body.cycle, status: body.outcome ? words(body.outcome) : "repairing",
        details: compact([body.changedPaths && body.changedPaths.length ? "changed: " + body.changedPaths.join(", ") : null, body.reason, body.taskId])
      }, h(FindingRows, { findings: body.findings || [] }));
    }

    const VERDICT = { no_longer_reproduces: ["ok", "no longer reproduces"], still_reproduces: ["bad", "still reproduces"], cannot_tell: ["warn", "cannot tell"] };
    function RetestView({ body }) {
      const done = body.status !== "running";
      const verdicts = body.verdicts || [];
      const worst = verdicts.some((v) => v.verdict === "still_reproduces") ? "bad" : verdicts.some((v) => v.verdict !== "no_longer_reproduces") ? "warn" : "ok";
      const tone = !done ? "run" : body.accepted ? worst : "bad";
      return h(Card, {
        type: "retest", tone, title: body.label + (body.evidenceOnly && !/evidence-only/i.test(body.label) ? " · evidence only" : ""), status: !done ? "Sentry run " + words(body.runStatus || "starting") : body.accepted === false ? "evidence not accepted" : words(body.outcome || body.status),
        details: compact([body.runId ? "run " + body.runId : null, body.revisionId ? "candidate revision " + body.revisionId : null, body.carriedByFinalQa ? "carried by the accepted final QA attempt (no repair, no new candidate)" : null, ...agentLines(body), body.abandoned])
      }, ...verdicts.map((v, i) => {
        const [vt, text] = VERDICT[v.verdict] || ["warn", words(v.verdict)];
        return h("div", { key: v.findingKey || i, style: STYLE.row }, h("span", { style: STYLE.grow }, v.title), h("span", { style: { ...STYLE.small, color: TONE[vt] } }, text));
      }));
    }

    // ── the operator gate: the existing Task API operations and the host's own confirmation; nothing is decided here ──
    async function task(operation, input) {
      const response = await fetch("/nexus/tasks/v1/" + operation, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ schemaVersion: 1, requestId: "chat-" + Date.now().toString(36), input }) });
      return response.json();
    }

    function buildDecisions(gate, draft) {
      const decisions = [];
      for (const key of gate.findingKeys || []) {
        const d = draft["f:" + key];
        if (d && d.action === "keep-open") decisions.push({ findingKey: key, decision: "keep-open", reason: (d.reason || "").trim() });
        if (d && d.action === "acknowledge") decisions.push({ findingKey: key, decision: "acknowledge", verdict: d.verdict || gate.verdicts[0], reason: (d.reason || "").trim() });
      }
      for (const e of gate.escalations || []) {
        const d = draft["e:" + e.index];
        if (d && (d.action === "0" || d.action === "1")) decisions.push({ decision: "resolve-escalation", escalationIndex: e.index, grantCycles: Number(d.action), reason: (d.reason || "").trim() });
      }
      if (draft.reject && draft.reject.checked) decisions.push({ decision: "reject-feature", reason: (draft.reject.reason || "").trim() });
      return decisions;
    }

    function GateForm({ featureId, gateId }) {
      const [gate, setGate] = react.useState(null);
      const [draft, setDraft] = react.useState({});
      const [message, setMessage] = react.useState(null);
      const [busy, setBusy] = react.useState(false);
      // one idempotency key per form: a repeated click can never record a second decision
      const key = react.useRef("chat-gate-" + gateId.slice(5, 21) + "-" + Math.random().toString(36).slice(2, 10));
      react.useEffect(() => {
        let live = true;
        task("novaGate", { featureId }).then((answer) => {
          if (!live) return;
          if (!answer.ok) setMessage(answer.error.message);
          else if (!answer.data.pending || answer.data.gateId !== gateId) setMessage("This gate is no longer pending.");
          else setGate(answer.data);
        }).catch(() => live && setMessage("The gate could not be loaded."));
        return () => { live = false; };
      }, [featureId, gateId]);
      if (!gate) return h(Line, null, message || "Loading the gate…");
      const set = (id, patch) => setDraft((d) => ({ ...d, [id]: { ...(d[id] || {}), ...patch } }));
      const select = (id, field, options) => h("select", { style: STYLE.field, value: (draft[id] || {})[field] || options[0][0], onChange: (e) => set(id, { [field]: e.target.value }) }, ...options.map(([value, text]) => h("option", { key: value, value }, text)));
      const reason = (id, placeholder) => h("textarea", { style: { ...STYLE.field, width: "100%", marginTop: 4, boxSizing: "border-box" }, rows: 2, placeholder, value: (draft[id] || {}).reason || "", onChange: (e) => set(id, { reason: e.target.value }) });
      const decisions = buildDecisions(gate, draft);
      const submit = async () => {
        setBusy(true);
        setMessage("Waiting for the host. Approve or deny the confirmation dialog on this computer if one appears.");
        try {
          const answer = await task("novaDecide", { featureId, gateId, idempotencyKey: key.current, decisions });
          setMessage(answer.ok ? "Decision recorded by the Controller." : answer.error.message);
        } catch { setMessage("The decision request failed; reload to see what the Controller recorded."); }
        setBusy(false);
      };
      return h("div", { style: { marginTop: 6 } },
        ...(gate.findings || []).filter(Boolean).map((f) => h("div", { key: f.key, style: { marginTop: 8 } },
          h("div", { style: STYLE.grow }, (f.severity || "") + " · " + f.title + (f.runId ? " · run …" + String(f.runId).slice(-6) : "")),
          f.description ? h("div", { style: { fontSize: 12, color: faint } }, f.description) : null,
          h("div", { style: { ...STYLE.row, flexWrap: "wrap" } }, select("f:" + f.key, "action", [["", "no decision"], ["keep-open", "keep open"], ["acknowledge", "acknowledge"]]),
            (draft["f:" + f.key] || {}).action === "acknowledge" ? select("f:" + f.key, "verdict", gate.verdicts.map((v) => [v, words(v)])) : null),
          (draft["f:" + f.key] || {}).action ? reason("f:" + f.key, "Justification (an acknowledgement needs at least " + gate.minReason + " characters)") : null)),
        ...(gate.escalations || []).map((e) => h("div", { key: e.index, style: { marginTop: 8 } },
          h("div", { style: STYLE.grow }, words(e.code) + ": " + e.reason),
          select("e:" + e.index, "action", [["", "no decision"], ["0", "finish without more repairs (summary + still to do)"], ["1", "resolve and grant 1 repair cycle"]]),
          (draft["e:" + e.index] || {}).action ? reason("e:" + e.index, "Justification (at least 20 characters)") : null)),
        h("label", { style: { display: "block", marginTop: 8 } }, h("input", { type: "checkbox", checked: Boolean(draft.reject && draft.reject.checked), onChange: (e) => set("reject", { checked: e.target.checked }) }), " Reject this feature"),
        draft.reject && draft.reject.checked ? reason("reject", "Why the feature is refused (at least 20 characters)") : null,
        h("div", { style: { ...STYLE.row, alignItems: "center", marginTop: 8 } },
          h("button", { type: "button", style: { ...STYLE.button, opacity: busy || !decisions.length ? 0.5 : 1 }, disabled: busy || !decisions.length, onClick: submit }, "Record decision"),
          message ? h("span", { style: { ...STYLE.grow, fontSize: 12, color: muted } }, message) : null));
    }

    function GateView({ body, featureId }) {
      const [open, setOpen] = react.useState(false);
      if (body.state === "superseded") return h(Card, { type: "gate", tone: "idle", title: "Operator gate", status: "no longer pending" });
      if (body.state === "decided") {
        return h(Card, { type: "gate", tone: "ok", title: "Operator decision recorded", status: body.by || "", details: compact([body.gateId, body.at]) },
          h(Line, null, (body.results || []).map((r) => words(r.decision) + (r.grantCycles !== null && r.grantCycles !== void 0 ? " (grant " + r.grantCycles + ")" : "") + (r.ok ? "" : " — refused " + r.code)).join(" · ")));
      }
      return h(Card, { type: "gate", tone: "warn", title: "Operator decision required", status: body.expired ? "expired" : "waiting for you", details: compact([body.gateId, body.expiresAt ? "expires " + body.expiresAt : null]) },
        ...(body.escalations || []).map((e) => h(Line, { key: "e" + e.index }, words(e.code) + ": " + e.reason)),
        !open && body.findings && body.findings.length ? h(FindingRows, { findings: body.findings }) : null,
        open ? h(GateForm, { featureId, gateId: body.gateId }) : h("button", { type: "button", style: { ...STYLE.button, marginTop: 6 }, onClick: () => setOpen(true) }, "Review and decide"));
    }

    function ResultView({ body }) {
      if (body.state === "superseded") return h(Card, { type: "result", tone: "idle", title: "Lifecycle resumed after a stop" });
      if (body.state === "accepted") {
        const unresolved = (body.unresolved || []).length; const residual = (body.residual || []).length;
        return h(Card, {
          type: "result", tone: "ok", title: residual ? "Done, with " + residual + " known finding" + (residual === 1 ? "" : "s") : "Controller accepted the result",
          status: residual ? "with known findings" : body.cleanAcceptance ? "clean" : "with recorded exceptions",
          details: compact([body.finalTreeDigest ? "final tree " + body.finalTreeDigest : null, body.at, body.authority ? "authority: " + body.authority : null])
        }, h(Line, null, body.repairIterations + " repair iteration(s) · " + unresolved + " unresolved finding(s) · " + body.acknowledged + " operator acknowledgement(s)"),
          residual ? h(Line, null, "The repair limits were used up. These minor findings stay open and were accepted by policy, not fixed:") : null,
          residual ? h(FindingRows, { findings: body.residual }) : null,
          unresolved ? h(FindingRows, { findings: body.unresolved }) : null);
      }
      if (body.state === "refused") return h(Card, { type: "result", tone: "bad", title: "Controller refused the result", status: "refused" }, h(Line, null, body.reason));
      if (body.state === "finished-open") return h(FinishedView, { body });
      if (body.code === "NO_WORKSPACE_CHANGE" && body.workerReply) {
        return h(Card, { type: "result", tone: "warn", title: "No files changed", status: "nothing to verify", details: compact([compact([body.code, body.message]).join(": ")]) },
          h(Line, null, "The worker replied:"),
          h("div", { style: STYLE.reply, "data-nexus-nova-reply": true }, body.workerReply),
          h(Line, null, "Nothing was verified or accepted. Your next message starts a new task: it will see your earlier messages, but not this reply."));
      }
      return h(Card, { type: "result", tone: "bad", title: "Nexus Nova stopped", status: words(body.state) }, h(Line, null, compact([body.code, body.message]).join(": ")));
    }

    // Finished without further repairs (owner decision 2026-12-03): what was done, and what is still to do. Not an acceptance: the open findings stay open.
    function FinishedView({ body }) {
      const done = body.done || {}; const todo = body.stillToDo || [];
      const [copied, setCopied] = react.useState(false);
      const section = (title) => h("div", { style: { ...STYLE.small, fontWeight: 600, marginTop: 10 } }, title);
      const bullets = (items) => h("ul", { style: { margin: "4px 0 0 18px", padding: 0 } }, items.map((t, i) => h("li", { key: i, style: STYLE.small }, t)));
      const doneLines = compact([
        done.checksPassed && done.checksPassed.length ? "Checks passed: " + done.checksPassed.join(", ") : null,
        done.fixed && done.fixed.length ? done.fixed.length + " QA finding(s) fixed during " + done.repairIterations + " repair attempt(s)" : (done.repairIterations ? done.repairIterations + " repair attempt(s)" : null),
        done.repairedPaths && done.repairedPaths.length ? "Files changed by the repairs: " + done.repairedPaths.slice(0, 12).join(", ") + (done.repairedPaths.length > 12 ? " …" : "") : null,
      ]);
      const skipped = body.skipped || []; const byController = body.by === "controller";
      const why = { N03_REPAIR_LIMIT: "the repair attempts were used up", N03_NO_PROGRESS: "a repair attempt ended with the same problems as the one before", N03_REPAIR_NO_CHANGE: "a repair attempt changed nothing", N03_REPAIR_BUDGET: "the task budget had no room for another repair", SENTRY_REPAIR_LIMITS: "the QA repair limits were used up" }[body.cause] || (byController ? "the task budget ran out" : null);
      const atLimit = body.cause === "SENTRY_REPAIR_LIMITS"; const left = skipped.length + todo.length;
      return h(Card, { type: "result", tone: "warn", title: atLimit && body.planVerified ? "Done, with " + left + " open finding" + (left === 1 ? "" : "s") : "Finished with open issues", status: left + " still to do", details: compact([body.by && !byController ? "decided by " + body.by : null, body.at, body.reason]) },
        h(Line, null, atLimit
          ? (body.planVerified ? "Every plan item was built and verified. " : "") + "The QA repair limits were used up, so Nexus Nova finished instead of waiting for you. The findings below were not fixed, accepted or acknowledged: copy the follow-up request to start a second run that fixes them."
          : byController
          ? "Nexus Nova could not finish everything (" + why + "), so it stopped instead of retrying. The work done is kept; what was skipped is listed below. This is not an acceptance."
          : "No more repair attempts were granted, so Nexus Nova stopped here. This is not an acceptance: the open QA findings stay open."),
        section("Done"),
        done.built && done.built.length ? bullets(done.built) : null,
        doneLines.length ? bullets(doneLines) : null,
        skipped.length ? section("Skipped") : null,
        skipped.length ? h(FindingRows, { findings: skipped }) : null,
        section("Still to do"),
        todo.length ? h(FindingRows, { findings: todo }) : h(Line, null, skipped.length ? "Nothing else open was recorded." : "Nothing open was recorded."),
        body.nextPrompt ? h("button", { type: "button", style: { ...STYLE.button, marginTop: 8 }, onClick: () => { try { navigator.clipboard.writeText(body.nextPrompt); setCopied(true) } catch (_) { /* no clipboard */ } } }, copied ? "Copied — paste it as your next message" : "Copy a follow-up request for what is left") : null);
    }

    // What the Controller carried into this task from earlier requests of the conversation: exactly those messages, and every one it did not carry.
    function ContextView({ body }) {
      const [fresh, setFresh] = react.useState(null);
      const carried = body.carried || []; const omitted = body.omitted || [];
      const title = carried.length ? "Carried from earlier requests: " + carried.length + " message" + (carried.length === 1 ? "" : "s") : body.freshExcluded ? "Started fresh: no earlier request carried" : "No earlier request carried";
      const startFresh = async () => {
        try { const r = await (await fetch("/nexus/nova-chat/conversation", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: body.conversationId, startFresh: true }) })).json(); setFresh(r && r.ok ? "ok" : "failed"); } catch (error) { setFresh("failed"); }
      };
      return h(Card, { type: "context", tone: omitted.length ? "warn" : "idle", title, status: body.complete ? "complete" : "incomplete" },
        omitted.length ? h(Line, null, "Not carried: " + omitted.map((o) => "#" + o.index).join(", ") + " (" + (omitted.some((o) => o.reason === "context-limit") ? "context limit" : "text unavailable") + "). Instructions in those messages were not given to this task.") : null,
        body.freshExcluded ? h(Line, null, body.freshExcluded + " earlier message(s) left out because you started fresh.") : null,
        ...carried.map((e) => h("details", { key: "c" + e.index, style: STYLE.details, "data-nexus-nova-carried": e.index }, h("summary", { style: STYLE.summary }, "#" + e.index + " \u2014 " + e.outcome), h("div", { style: STYLE.reply }, e.text))),
        body.conversationId ? h("div", { style: { marginTop: 6 } }, fresh === "ok" ? h(Line, null, "Your next request will start fresh: nothing earlier will be carried.") : h("button", { type: "button", "data-nexus-nova-start-fresh": true, style: STYLE.button, onClick: startFresh }, fresh === "failed" ? "Start fresh failed \u2014 try again" : "Start fresh for the next request")) : null);
    }

    const VIEWS = { context: ContextView, strategy: StrategyView, execution: ExecutionView, scan: ScanView, repair: RepairView, retest: RetestView, gate: GateView, result: ResultView };

    // ── the way back from a worker session ──────────────────────────────
    // Docked above a worker session's read-only composer. The host says which conversation opened the worker; without that answer nothing is drawn.
    function BackToNova({ sessionId, openSession }) {
      const [parent, setParent] = react.useState(null);
      react.useEffect(() => {
        if (!WORKER_SESSION.test(String(sessionId))) return undefined;
        let live = true;
        fetch("/nexus/nova-chat/conversation?sessionId=" + encodeURIComponent(sessionId), { credentials: "same-origin" })
          .then((response) => response.json())
          .then((body) => { if (live && body && body.ok && body.data && body.data.parentSessionId) setParent({ of: sessionId, id: body.data.parentSessionId }); })
          .catch(() => {});
        return () => { live = false; };
      }, [sessionId]);
      if (!parent || parent.of !== sessionId) return null;
      return h("div", { style: { display: "flex", justifyContent: "center", padding: "0 0 8px" } },
        h("button", { type: "button", "data-nexus-nova-back": parent.id, style: { ...STYLE.button, fontSize: 13, padding: "5px 14px", background: "var(--dsw-alias-bg-layer-3)" }, onClick: () => openSession(parent.id) }, "\u2190 Back to Nova chat"));
    }

    function createNovaNode(blockWorker) {
      return function NovaNode({ node, openSession }) {
        const data = node && node.data;
        const sessions = data && data.body && data.body.sessions;
        // the composer of every linked worker session is blocked before it can be opened
        react.useEffect(() => { for (const s of sessions || []) blockWorker(s.sessionId); }, [sessions]);
        const View = data && VIEWS[data.type];
        return View ? jsx.jsx(View, { body: data.body, featureId: data.featureId, openSession }) : null;
      };
    }

    // ── Settings, Model Registry ────────────────────────────────────────
    // The one Nova assignment configuration, edited in DSH's own Settings. The models are the ones DSH is configured with (read live by the
    // host); the host validates every save. Nothing here starts a model request, and nothing is stored in the browser.
    const SETTINGS_URL = "/nexus/nova-chat/settings";
    const GROUPS = [
      ["simple", "Simple", [["primaryWorker", "Worker model", null]]],
      ["complex", "Complex", [["orchestrator", "Orchestrator model", "Plans the work and judges the worker's results."], ["primaryWorker", "Worker model", null]]],
      ["parallel", "Parallel", [["orchestrator", "Orchestrator model", "Splits the work into steps and judges them."], ["primaryWorker", "Primary worker model", "Runs the heaviest steps and steps other steps depend on."], ["secondaryWorker", "Secondary worker model", "Runs the other, independent steps."]]]
    ];
    const SHARED = [["classifier", "Strategy classifier", "Helps pick the strategy when the rules cannot."], ["reviewer", "Independent reviewer", "Reviews every candidate."]];
    const SHEET = {
      page: { maxWidth: 720, display: "flex", flexDirection: "column", gap: 12, color: label },
      title: { margin: 0, fontSize: 16, fontWeight: 500, lineHeight: "24px" },
      intro: { margin: 0, fontSize: 14, lineHeight: "22px", color: faint },
      card: { border: ".5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2))", background: "var(--dsw-alias-settings-card-fill, transparent)", borderRadius: "var(--dsw-radius-xl, 12px)", padding: "12px 14px", display: "flex", flexDirection: "column", gap: 12 },
      cardTitle: { fontSize: 14, fontWeight: 500, lineHeight: "22px" },
      field: { display: "flex", flexDirection: "column", gap: 6, minWidth: 0 },
      fieldLabel: { color: muted, fontSize: 12, fontWeight: 500, lineHeight: "18px" },
      input: { boxSizing: "border-box", border: ".5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2))", borderRadius: "var(--dsw-radius-md, 8px)", width: "100%", height: 32, font: "inherit", background: "var(--dsw-alias-bg-layer-1, transparent)", color: label, padding: "0 10px", fontSize: 14, minWidth: 0 },
      hint: { color: faint, fontSize: 12, lineHeight: "18px" },
      error: { color: "var(--dsw-alias-state-error-primary, #f85149)", fontSize: 12, lineHeight: "18px", overflowWrap: "anywhere" },
      ok: { color: "var(--dsw-alias-state-success-primary, #3fb950)", fontSize: 12, lineHeight: "18px" },
      two: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 10 },
      agent: { display: "flex", alignItems: "flex-start", gap: 10 },
      footer: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }
    };
    const keyOf = (provider, model) => provider + "\n" + model;
    const bare = (name) => name.replace(/\s*\([^()]*\)\s*$/, "");
    /** Short provider names (without a trailing description), kept full whenever two providers would otherwise read the same. */
    const providerLabels = (models) => { const full = new Map(models.map((m) => [m.provider, m.providerName])); const out = {}; for (const [id, name] of full) out[id] = [...full].some(([other, n]) => other !== id && bare(n) === bare(name)) ? name : bare(name); return out; };
    /** "Model — Provider": every model is shown with its provider; a provider suffix some model names carry is not repeated. */
    const optionLabel = (m, providers) => bare(m.name) + " — " + providers[m.provider];
    const splitKey = (key) => { const at = key.indexOf("\n"); return { provider: key.slice(0, at), model: key.slice(at + 1) }; };
    const draftOf = (data) => ({ assignments: JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(data.slots).reduce((m, [slot, s]) => { const [group, role] = slot.split("."); if (!m.has(group)) m.set(group, {}); m.get(group)[role] = s.value; return m; }, new Map())))), sentryAgents: data.sentry.selected.slice() });
    const stable = (v) => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

    function primitives() { try { return require("@deepseek-ai/dsh-client-ui-primitives"); } catch (error) { return null; } }
    function Action({ primary, disabled, onClick, children }) {
      const ui = primitives();
      if (ui && ui.Button) return jsx.jsx(ui.Button, { variant: primary ? "primary" : "outline", disabled, onClick, children });
      return jsx.jsx("button", { type: "button", style: { ...STYLE.button, padding: "5px 14px", opacity: disabled ? 0.5 : 1 }, disabled, onClick, children });
    }
    function Check({ label: text, checked, disabled, onChange }) {
      return h("label", { style: { display: "flex", alignItems: "center", gap: 8, fontSize: 14, color: disabled ? faint : label, cursor: disabled ? "default" : "pointer" } },
        h("input", { type: "checkbox", checked, disabled, onChange: (e) => onChange(e.target.checked) }), h("span", null, text));
    }

    function ModelSelect({ data, slot, value, onChange, title, hint }) {
      const state = data.slots[slot];
      const current = keyOf(value.provider, value.model);
      const listed = data.models.some((m) => m.key === current);
      const choice = state.choices[current];
      const changed = stable(value) !== stable(state.value);
      const problem = !listed ? (changed ? "DSH does not list this model" : state.problem || "DSH does not list this model") : (changed ? (choice && !choice.eligible ? choice.reason : null) : state.problem);
      const providers = [...new Set(data.models.map((m) => m.provider))];
      const names = providerLabels(data.models);
      return h("div", { style: SHEET.field },
        h("label", { style: SHEET.fieldLabel, htmlFor: "nova-" + slot }, title),
        // a worker model without a `medium` level needs an explicit one: its first reasoning level (not `off`) is filled in, and said so below
        h("select", { id: "nova-" + slot, "data-nova-slot": slot, style: SHEET.input, value: current, onChange: (e) => { const next = splitKey(e.target.value); const levels = (state.choices[e.target.value] || {}).reasoningLevels || []; if (/Worker$/.test(slot) && levels.length && !levels.includes("medium")) next.reasoningEffort = levels.find((l) => l !== "off") || levels[0]; onChange(next); } },
          listed ? null : h("option", { value: current }, value.model + " — " + value.provider + " (unavailable)"),
          ...providers.map((id) => {
            const models = data.models.filter((m) => m.provider === id);
            return h("optgroup", { key: id, label: names[id] }, ...models.map((m) => {
              const c = state.choices[m.key];
              return h("option", { key: m.key, value: m.key, disabled: !(c && c.eligible) && m.key !== current }, optionLabel(m, names) + (c && c.eligible ? (c.verified ? "" : " · Unverified") : " · " + (c ? c.reason : "not eligible")));
            }));
          })),
        problem ? h("div", { style: SHEET.error, role: "alert" }, problem) : null,
        // a label, never a barrier: Nova has no record that this model works in this role
        data.verification === "optional" && choice && choice.eligible && !choice.verified ? h("div", { style: SHEET.hint, "data-nova-unverified": true }, "Unverified: Nova has not tested this model in this role. If it cannot do the job, the task fails and says why.") : null,
        changed && value.reasoningEffort && /Worker$/.test(slot) ? h("div", { style: SHEET.hint }, "Reasoning effort: " + value.reasoningEffort + " (see Advanced).") : null,
        hint ? h("div", { style: SHEET.hint }, hint) : null);
    }

    /** Reasoning effort and output limit of one role: only levels verified for Nova AND offered by DSH for the selected model. */
    function Tuning({ data, slot, value, onChange, title }) {
      const state = data.slots[slot];
      const choice = state.choices[keyOf(value.provider, value.model)];
      const levels = (choice && choice.reasoningLevels) || [];
      const model = data.models.find((m) => m.key === keyOf(value.provider, value.model));
      const unchanged = value.provider === state.value.provider && value.model === state.value.model;
      const standard = unchanged && !state.value.reasoningEffort ? state.effectiveEffort : null;
      const patch = (field, next) => { const out = { ...value }; if (next === undefined) delete out[field]; else out[field] = next; onChange(out); };
      return h("div", { style: SHEET.two },
        h("div", { style: SHEET.field },
          h("label", { style: SHEET.fieldLabel, htmlFor: "nova-effort-" + slot }, title + " · reasoning effort"),
          h("select", { id: "nova-effort-" + slot, style: SHEET.input, disabled: !levels.length, value: value.reasoningEffort || "", onChange: (e) => patch("reasoningEffort", e.target.value || undefined) },
            h("option", { value: "" }, !levels.length ? "Not configurable for this model" : "Default" + (standard ? " (" + standard + ")" : "")),
            value.reasoningEffort && !levels.includes(value.reasoningEffort) ? h("option", { value: value.reasoningEffort }, value.reasoningEffort + " (unavailable)") : null,
            ...levels.map((l) => h("option", { key: l, value: l }, l)))),
        h("div", { style: SHEET.field },
          h("label", { style: SHEET.fieldLabel, htmlFor: "nova-limit-" + slot }, title + " · output limit (tokens)"),
          h("input", { id: "nova-limit-" + slot, type: "number", min: 256, step: 256, style: SHEET.input, value: value.maxOutputTokens || "", placeholder: "Default" + (unchanged && state.effectiveOutputLimit && !state.value.maxOutputTokens ? " (" + state.effectiveOutputLimit + ")" : "") + (model && model.outputLimit ? " · max " + model.outputLimit : ""),
            onChange: (e) => { const n = Number(e.target.value); patch("maxOutputTokens", e.target.value === "" || !Number.isInteger(n) || n <= 0 ? undefined : n); } })));
    }

    function SentryCard({ data, selected, onChange }) {
      const sentry = data.sentry;
      const ready = sentry.agents.filter((a) => a.ready).map((a) => a.id);
      const rows = sentry.agents.length ? sentry.agents : selected.map((id) => ({ id, name: id, ready: false, status: "unknown" }));
      const unknown = selected.filter((id) => !rows.some((a) => a.id === id)).map((id) => ({ id, name: id, ready: false, status: "not offered by this runtime" }));
      const allOn = ready.length > 0 && ready.every((id) => selected.includes(id)) && selected.every((id) => ready.includes(id));
      return h("section", { style: SHEET.card, "data-nova-sentry": true },
        h("div", { style: SHEET.cardTitle }, "Sentry verification"),
        h("div", { style: SHEET.hint }, "Every verification run, retest and final QA of a task uses the agents selected when it started." + (data.sentryRuntime ? " Runtime: " + data.sentryRuntime + "." : "")),
        sentry.connected ? null : h("div", { style: SHEET.error }, "Sentry is not connected: " + sentry.reason),
        h(Check, { label: "Select all ready agents (" + ready.length + ")", checked: allOn, disabled: !ready.length, onChange: (on) => onChange(on ? ready : []) }),
        ...[...rows, ...unknown].map((a) => h("div", { key: a.id, style: SHEET.agent },
          h("div", { style: { flex: "1 1 auto", minWidth: 0 } },
            h(Check, { label: a.name, checked: selected.includes(a.id), disabled: !a.ready && !selected.includes(a.id), onChange: (on) => onChange(on ? [...selected, a.id] : selected.filter((x) => x !== a.id)) }),
            h("div", { style: { ...SHEET.hint, paddingLeft: 24 } }, compact([a.connection, a.harness ? "harness " + a.harness : null]).join(" · "))),
          h("span", { style: a.ready ? SHEET.ok : SHEET.hint }, a.ready ? "Ready" : "Not ready · " + a.status))),
        selected.length ? null : h("div", { style: SHEET.error, role: "alert" }, "Select at least one verification agent."),
        // why the SAVED selection cannot run right now, as the host reports it
        ...(stable(selected.slice().sort()) === stable(sentry.selected.slice().sort()) ? sentry.problems.map((p) => h("div", { key: p, style: SHEET.error, role: "alert" }, "New tasks will not start: " + p + ".")) : []));
    }

    function ModelRegistrySection() {
      const [state, setState] = react.useState({ loading: true });
      const [draft, setDraft] = react.useState(null);
      const [busy, setBusy] = react.useState(false);
      const [notice, setNotice] = react.useState(null);
      const accept = (data) => { setState({ loading: false, active: true, data }); setDraft(draftOf(data)); };
      const load = async () => {
        try {
          const response = await fetch(SETTINGS_URL, { credentials: "same-origin", cache: "no-store" });
          const body = await response.json();
          if (!body.ok) setState({ loading: false, error: body.message || body.error });
          else if (!body.active) setState({ loading: false, active: false });
          else accept(body.data);
        } catch (error) { setState({ loading: false, error: "the settings could not be loaded" }); }
      };
      react.useEffect(() => { load(); }, []);
      const send = async (payload, done) => {
        setBusy(true); setNotice(null);
        try {
          const response = await fetch(SETTINGS_URL, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
          const body = await response.json();
          if (body.ok) { accept(body.data); setNotice({ ok: true, text: done }); }
          else setNotice({ ok: false, text: body.problems ? body.problems.map((p) => (p.slot ? p.slot + ": " : "") + p.message).join(" · ") : body.message || body.error });
        } catch (error) { setNotice({ ok: false, text: "the request failed; reload to see what is saved" }); }
        setBusy(false);
      };
      const shell = (...children) => h("div", { style: SHEET.page, "data-nova-model-registry": true }, h("h2", { style: SHEET.title }, "Model Registry"),
        h("p", { style: SHEET.intro }, "The models Nexus Nova uses. Providers, models and API keys are configured in DSH (Settings, Models). Saved changes apply to new tasks only; a running task keeps the models it started with."), ...children);
      if (state.loading) return shell(h("div", { style: SHEET.hint }, "Reading the DSH model catalog…"));
      if (state.error) return shell(h("div", { style: SHEET.error, role: "alert" }, state.error), h("div", null, h(Action, { onClick: () => { setState({ loading: true }); load(); } }, "Retry")));
      if (!state.active) return shell(h("div", { style: SHEET.hint }, "Nexus Nova is not active on this host, so there are no Nova settings to edit."));
      const data = state.data;
      const set = (group, role, value) => { setNotice(null); setDraft({ ...draft, assignments: { ...draft.assignments, [group]: { ...draft.assignments[group], [role]: value } } }); };
      const dirty = stable(draft) !== stable(draftOf(data));
      const select = (group, role, title, hint) => h(ModelSelect, { key: group + "." + role, data, slot: group + "." + role, value: draft.assignments[group][role], title, hint, onChange: (route) => set(group, role, route) });
      const tuning = (group, role, title) => h(Tuning, { key: "t" + group + role, data, slot: group + "." + role, value: draft.assignments[group][role], title, onChange: (value) => set(group, role, value) });
      const disconnected = data.catalog.providers.filter((p) => !p.connected);
      const invalid = Object.values(data.slots).filter((s) => s.problem).length + data.sentry.problems.length;
      return shell(
        data.unreadable ? h("div", { style: SHEET.error, role: "alert" }, data.unreadable) : null,
        data.catalog.ok ? null : h("div", { style: SHEET.error, role: "alert" }, data.catalog.reason),
        invalid && !dirty ? h("div", { style: SHEET.error, role: "alert" }, "Nexus Nova will not start a new task until the problems marked below are fixed. Nothing is substituted.") : null,
        ...GROUPS.map(([group, title, roles]) => h("section", { key: group, style: SHEET.card, "data-nova-group": group }, h("div", { style: SHEET.cardTitle }, title), ...roles.map(([role, name, hint]) => select(group, role, name, hint)))),
        h(SentryCard, { data, selected: draft.sentryAgents, onChange: (agents) => { setNotice(null); setDraft({ ...draft, sentryAgents: agents }); } }),
        h("details", { style: SHEET.card, "data-nova-advanced": true }, h("summary", { style: { ...SHEET.cardTitle, cursor: "pointer" } }, "Advanced"),
          h("div", { style: { display: "flex", flexDirection: "column", gap: 12, marginTop: 12 } },
            ...SHARED.flatMap(([role, name, hint]) => [select("shared", role, name, hint), tuning("shared", role, name)]),
            ...GROUPS.flatMap(([group, title, roles]) => roles.map(([role, name]) => tuning(group, role, title + " " + name.replace(/ model$/, "").toLowerCase()))),
            h("div", { style: SHEET.hint }, data.verification === "optional" ? "Development mode: any model DSH lists can be selected for any role. Reasoning levels and limits are the ones DSH declares." : "Only models verified for Nexus Nova can be selected; other DSH models are listed with the reason."),
            disconnected.length ? h("div", { style: SHEET.hint }, "DSH providers without a usable model: " + disconnected.map((p) => p.name).join(", ")) : null)),
        h("div", { style: SHEET.footer },
          h(Action, { primary: true, disabled: busy || !dirty || !draft.sentryAgents.length, onClick: () => send({ action: "save", expectedRevision: data.revision, assignments: draft.assignments, sentryAgents: draft.sentryAgents }, "Saved. New tasks use these settings.") }, busy ? "Working…" : "Save"),
          dirty ? h(Action, { disabled: busy, onClick: () => { setNotice(null); setDraft(draftOf(data)); } }, "Discard changes") : null,
          h(Action, { disabled: busy || (data.isDefault && !data.unreadable), onClick: () => send({ action: "reset" }, "Reset to the qualified defaults.") }, "Reset to defaults"),
          h("span", { style: SHEET.hint }, dirty ? "Unsaved changes" : data.isDefault ? "Qualified defaults" : "Saved settings, revision " + data.revision)),
        notice ? h("div", { style: notice.ok ? SHEET.ok : SHEET.error, role: "status" }, notice.text) : null);
    }

    // ── Settings: Subscriptions ─────────────────────────────────────────
    // The connect and disconnect switch of the ChatGPT plan route. The host runs the sign-in and holds the grant; this page shows its state and the
    // one link to OpenAI's own sign-in page. DSH has no screen for this.
    const SUBSCRIPTIONS_URL = "/nexus/subscriptions";
    const SIGN_IN_PAGE = "https://auth.openai.com/";
    const SUBSCRIPTION_STATE = { connected: ["ok", "Connected"], disconnected: ["idle", "Not connected"], connecting: ["run", "Waiting for you to sign in"], "reauth-required": ["warn", "Sign in again"], "own-api-key-route": ["idle", "Uses your API key"], unsupported: ["idle", "Not available"] };
    function SubscriptionCard({ name, state, children }) {
      const [tone, text] = SUBSCRIPTION_STATE[state] || ["idle", words(state)];
      return h("div", { style: SHEET.card, "data-nexus-subscription": name },
        h("div", { style: STYLE.head }, h("span", { style: STYLE.dot(tone), "aria-hidden": true }), h("span", { style: SHEET.cardTitle }, name), h("span", { style: STYLE.status(tone) }, text)),
        children);
    }
    function SubscriptionsSection() {
      const [data, setData] = react.useState(null);
      const [problem, setProblem] = react.useState(null);
      const [busy, setBusy] = react.useState(false);
      const [redirect, setRedirect] = react.useState("");
      const load = () => fetch(SUBSCRIPTIONS_URL, { credentials: "same-origin" }).then((r) => r.json()).then((body) => { if (body && body.ok) { setData(body.data); } else setProblem("Subscriptions are not available on this host."); }).catch(() => setProblem("The host did not answer."));
      const connecting = Boolean(data && data.chatgpt.state === "connecting");
      react.useEffect(() => { load(); if (!connecting) return undefined; const timer = setInterval(load, 2000); return () => clearInterval(timer); }, [connecting]);
      const send = async (action, extra) => {
        setBusy(true); setProblem(null);
        try {
          const body = await (await fetch(SUBSCRIPTIONS_URL, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...(extra || {}) }) })).json();
          if (body.data) setData(body.data);
          if (!body.ok) setProblem(body.message || words(body.error || "refused"));
        } catch (error) { setProblem("The request failed; reload to see the current state."); }
        setBusy(false);
      };
      if (!data) return h("div", { style: SHEET.page }, h("h2", { style: SHEET.title }, "Subscriptions"), h("p", { style: SHEET.intro }, problem || "Loading…"));
      const chat = data.chatgpt;
      const signInUrl = chat.signIn && typeof chat.signIn.url === "string" && chat.signIn.url.startsWith(SIGN_IN_PAGE) ? chat.signIn.url : null;
      return h("div", { style: SHEET.page, "data-nexus-subscriptions": true },
        h("h2", { style: SHEET.title }, "Subscriptions"),
        h("p", { style: SHEET.intro }, "Connect a subscription, then choose its models under Model Registry."),
        h(SubscriptionCard, { name: "ChatGPT", state: chat.state },
          h("div", { style: SHEET.hint }, "Uses your ChatGPT plan through OpenAI's Sign in with ChatGPT. This route never uses or bills an API key."),
          chat.reason ? h("div", { style: SHEET.error }, chat.reason) : null,
          chat.error ? h("div", { style: SHEET.error, role: "alert" }, "Sign-in failed: " + chat.error) : null,
          chat.state === "connected" ? h("div", { style: SHEET.hint }, chat.accountModels ? "Model Registry offers the " + chat.accountModels.count + " models OpenAI lists for your account." : "Your account's model list has not been read, so Model Registry offers every ChatGPT model DSH knows. A model your plan lacks fails when used.") : null,
          connecting ? h("div", { style: SHEET.field },
            signInUrl ? h("a", { href: signInUrl, target: "_blank", rel: "noreferrer", "data-nexus-sign-in-link": true, style: { color: TONE.run, fontSize: 14 } }, "Open the ChatGPT sign-in page") : h("div", { style: SHEET.hint }, "Preparing the sign-in page…"),
            h("label", { style: SHEET.fieldLabel, htmlFor: "nexus-sign-in-address" }, "If the page after signing in does not load, paste its full address here"),
            h("input", { id: "nexus-sign-in-address", style: SHEET.input, value: redirect, autoComplete: "off", onChange: (e) => setRedirect(e.target.value) })) : null,
          h("div", { style: SHEET.footer },
            chat.state === "disconnected" || chat.state === "reauth-required" ? h(Action, { primary: true, disabled: busy, onClick: () => send("connect") }, "Continue with ChatGPT") : null,
            connecting ? h(Action, { disabled: busy || !redirect, onClick: () => { send("redirect", { url: redirect }); setRedirect(""); } }, "Submit address") : null,
            connecting ? h(Action, { disabled: busy, onClick: () => send("cancel") }, "Cancel") : null,
            chat.state === "connected" ? h(Action, { disabled: busy, onClick: () => send("refresh-models") }, "Refresh models") : null,
            chat.state === "connected" || chat.state === "reauth-required" ? h(Action, { disabled: busy, onClick: () => send("disconnect") }, "Disconnect") : null),
          problem ? h("div", { style: SHEET.error, role: "alert" }, problem) : null,
          h("div", { style: SHEET.hint }, "Output limits set in Model Registry are not sent to ChatGPT, which does not accept them. See your usage in ChatGPT under Settings, Usage. Disconnect removes the sign-in from this computer; remove Nexus from your account in ChatGPT's settings.")),
        h(SubscriptionCard, { name: "Claude", state: data.claude.state },
          h("div", { style: SHEET.hint }, data.claude.reason),
          h("a", { href: data.claude.link, target: "_blank", rel: "noreferrer", style: { color: muted, fontSize: 12 } }, "Anthropic's rule")));
    }

    const inject = ["uiConversation", "uiWorkspace", "slots"];
    function apply(ctx) {
      let blocks = null;
      const pending = new Set();
      const blockWorker = (sessionId) => {
        if (!WORKER_SESSION.test(String(sessionId))) return;
        // an affordance only: the host refuses every input a worker session did not receive from its own driver
        if (blocks) blocks.set(sessionId, { reason: WORKER_BLOCK }); else pending.add(sessionId);
      };
      ctx.uiConversation.events.register(novaNodeDefinition);
      // DSH's own Settings dialog gets one Nova page (the slot DSH's Models page uses)
      ctx.slots.inject("settings.section", () => ctx.slots.register({ name: "settings.section", id: "nexus-model-registry", order: 11, label: () => "Model Registry" }, ModelRegistrySection));
      ctx.slots.inject("settings.section", () => ctx.slots.register({ name: "settings.section", id: "nexus-subscriptions", order: 12, label: () => "Subscriptions" }, SubscriptionsSection));
      ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
        name: "conversation.chat.node",
        key: NODE_KIND,
        inject: () => ({ openSession: (sessionId) => { blockWorker(sessionId); ctx.uiWorkspace.openSession(sessionId); } })
      }, createNovaNode(blockWorker)));
      ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
        name: "conversation.input.dock",
        id: "nexus-nova-back",
        order: 30,
        inject: (sessionId) => ({ sessionId, openSession: (id) => ctx.uiWorkspace.openSession(id) })
      }, BackToNova));
      ctx.inject(["conversation", "sessions"], (scope) => {
        blocks = scope.conversation.blocks;
        for (const sessionId of pending) blockWorker(sessionId);
        pending.clear();
        const sync = () => { const state = scope.sessions.list.getSnapshot(); for (const id of Object.keys((state && state.byId) || {})) blockWorker(id); };
        scope.effect(() => scope.sessions.list.subscribe(sync), "nexus-nova-chat: read-only worker composers");
        sync();
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.novaNodeDefinition = novaNodeDefinition;
    exports.buildDecisions = buildDecisions;
    return module.exports;
  }
});
