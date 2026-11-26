window.__ModuleLoader__.load({
  id: "@nexus/nova-chat",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const jsx = require("react/jsx-runtime");
    const react = require("react");

    // The records are written by the Controller's conversation adapter (config/nexus/nova-conversation.cjs). This plugin only draws them inside the native Chat
    // and links to the native worker sessions: it renders no agent message, reasoning or tool call, and decides nothing.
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
          select("e:" + e.index, "action", [["", "no decision"], ["0", "resolve, grant no further repair cycle"], ["1", "resolve and grant 1 repair cycle"]]),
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
        const unresolved = (body.unresolved || []).length;
        return h(Card, {
          type: "result", tone: "ok", title: "Controller accepted the result", status: body.cleanAcceptance ? "clean" : "with recorded exceptions",
          details: compact([body.finalTreeDigest ? "final tree " + body.finalTreeDigest : null, body.at, body.authority ? "authority: " + body.authority : null])
        }, h(Line, null, body.repairIterations + " repair iteration(s) · " + unresolved + " unresolved finding(s) · " + body.acknowledged + " operator acknowledgement(s)"),
          unresolved ? h(FindingRows, { findings: body.unresolved }) : null);
      }
      if (body.state === "refused") return h(Card, { type: "result", tone: "bad", title: "Controller refused the result", status: "refused" }, h(Line, null, body.reason));
      return h(Card, { type: "result", tone: "bad", title: "Nexus Nova stopped", status: words(body.state) }, h(Line, null, compact([body.code, body.message]).join(": ")));
    }

    const VIEWS = { strategy: StrategyView, execution: ExecutionView, scan: ScanView, repair: RepairView, retest: RetestView, gate: GateView, result: ResultView };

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
      ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
        name: "conversation.chat.node",
        key: NODE_KIND,
        inject: () => ({ openSession: (sessionId) => { blockWorker(sessionId); ctx.uiWorkspace.openSession(sessionId); } })
      }, createNovaNode(blockWorker)));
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
