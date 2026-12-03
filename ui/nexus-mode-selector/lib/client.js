window.__ModuleLoader__.load({
  id: "@nexus/mode-selector",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    let react_jsx_runtime = require("react/jsx-runtime");
    let react = require("react");

    // Internal bootstrap ONLY (Phase M2.1): the MODE KEYS are the agent-preset
    // ids a session carries for its whole life ("aih-engineering")
    // and are the stable contract the controller's composer
    // boot heuristic classifies on. The model values below are the LEGACY DSH
    // agent-default-model bindings applied at session creation; in engineering
    // mode the Engineering Profile selector supersedes them, so treat this
    // table as UI bootstrap plumbing, not as a model-preference surface.
    const MODE_SELECTIONS = Object.freeze({
      "aih-engineering": Object.freeze({
        provider: "flash-max-direct",
        model: "deepseek-v4-flash",
        reasoningEffort: "max"
      })
    });
    const SUPPORTED_MODES = new Set(Object.keys(MODE_SELECTIONS));
    // DSH 0.2.x: the preset registry owns this settings namespace; the user default is its `selectedDefault`.
    const AGENT_PRESET_SETTINGS_NS = "agent-preset-registry";

    function presetOf(session) {
      if (session && typeof session.agentPreset === "string") return session.agentPreset;
      const value = session && session.projectionValues && session.projectionValues.agentPreset;
      return typeof value === "string" ? value : void 0;
    }

    function currentSession(scope) {
      const state = scope.sessions.list.getSnapshot();
      // DSH 0.2.x has no `state.current`: the displayed session is the main-view-retained one.
      if (typeof state.current === "string" && state.byId[state.current]) return state.byId[state.current];
      for (const id of Object.keys(state.byId || {})) {
        const entry = state.byId[id];
        if (entry && entry.retainedBy && (entry.retainedBy.mainView || 0) > 0) return entry;
      }
      return void 0;
    }

    function displayedPreset(session, fallback) {
      const value = presetOf(session);
      return value !== void 0 && SUPPORTED_MODES.has(value) ? value : fallback;
    }

    function sameSelection(left, right) {
      return !!left && left.provider === right.provider && left.model === right.model && (left.reasoningEffort || void 0) === (right.reasoningEffort || void 0);
    }

    // Phase M3 (TASK-0040): the ENGINE plane of a new session follows the
    // preferred Nexus profile, not the mode label. The mode picker keeps its
    // two user-facing modes; when the controller's shared `nexusEngineState`
    // says the preferred profile selects engine=muse, the Normal Engineering
    // mode maps onto the engine's INTERNAL agent preset ('aih-muse') for the
    // blank session about to be configured. Every other engine — and any
    // condition where the mapping is not provably available (service absent,
    // snapshot null, malformed id, host without the preset) — maps to the
    // mode id itself, which is exactly the pre-M3 behavior. Fail closed to
    // legacy, never to a guessed preset id.
    function resolveEnginePreset(engineState, knownPresetIds, modeId) {
      if (modeId !== "aih-engineering") return modeId;
      if (!engineState || typeof engineState.getSnapshot !== "function") return modeId;
      let snapshot;
      try { snapshot = engineState.getSnapshot(); } catch { return modeId; }
      if (!snapshot || snapshot.engine !== "muse") return modeId;
      if (!snapshot.preferredRoute || typeof snapshot.preferredRoute.provider !== "string" || !snapshot.preferredRoute.provider || typeof snapshot.preferredRoute.model !== "string" || !snapshot.preferredRoute.model) return modeId;
      const agentPreset = typeof snapshot.engineAgentPreset === "string" ? snapshot.engineAgentPreset : "";
      if (!/^[a-z0-9][a-z0-9-]*$/.test(agentPreset)) return modeId;
      if (!knownPresetIds || !knownPresetIds.has(agentPreset)) return modeId;
      return agentPreset;
    }

    function createModeStore(initial) {
      let snapshot = initial;
      const listeners = new Set();
      return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        patch: (patch) => {
          snapshot = { ...snapshot, ...patch };
          for (const listener of [...listeners]) {
            try { listener(); } catch { /* UI observers must not break mode state */ }
          }
        }
      };
    }

    // Nexus Nova is ONE user-facing mode of the Controller (the Strategy Router chooses Simple, Complex or Parallel automatically). It has its OWN agent preset,
    // so no Engineering plane runs in a Nova conversation: choosing it binds the BLANK conversation to the Controller on the host (@nexus/nova-chat) and puts the
    // conversation on that preset, after which every message
    // sent through the ordinary composer starts a Controller-owned lifecycle in that same conversation. The binding lives on the host; this is only its switch.
    const NEXUS_NOVA_OPTION = "__nexus-nova";
    const NOVA_PRESET = "aih-nova-worker";   // never a saved default and never one of the Engineering modes
    // Owner decision 2026-12-03: Nexus Nova is the default mode of a NEW (blank) conversation whenever the host reports production Nova available.
    // The DSH preset default stays an Engineering mode (a Nova preset without its Controller binding must never run); instead the blank conversation
    // is bound to Nova here, exactly as choosing Nova does. Choosing an Engineering mode turns the default off (remembered in this browser profile);
    // choosing Nova turns it back on. A host without Nova available keeps the Engineering default.
    const NOVA_DEFAULT_KEY = "nexus.mode.novaDefault";
    function novaDefaultOn() {
      try { return typeof localStorage === "undefined" || localStorage.getItem(NOVA_DEFAULT_KEY) !== "off"; } catch { return true; }
    }
    function rememberNovaDefault(on) {
      try { if (typeof localStorage !== "undefined") localStorage.setItem(NOVA_DEFAULT_KEY, on ? "on" : "off"); } catch { /* the default stays as it was */ }
    }
    const NOVA_CONVERSATION_ROUTE = "/nexus/nova-chat/conversation";
    async function novaConversationRequest(sessionId, enabled) {
      const response = enabled === undefined
        ? await fetch(NOVA_CONVERSATION_ROUTE + "?sessionId=" + encodeURIComponent(sessionId), { credentials: "same-origin" })
        : await fetch(NOVA_CONVERSATION_ROUTE, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, enabled }) });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body || !body.ok) throw new Error((body && (body.message || body.error)) || "Nexus Nova is unavailable (" + response.status + ").");
      return body.data;
    }

    function createModeController(scope, novaRequest = novaConversationRequest) {
      // DSH 0.2.x: unary RPC and events both live on `ctx.remote` (`remote.<namespace>.<method>`).
      const remote = scope.remote;
      const store = createModeStore({ options: [], current: "", busy: false, error: null });
      let fallback = "";
      let staged;
      let applying = false;
      let disposed = false;
      // Phase M3: the shared engine mapping arrives late (the controller row
      // boots before this plugin and publishes `nexusEngineState`); it is
      // attached like the controller's own mode bridge. Null until then.
      let engineState = null;
      let stopEngineState = null;
      let knownPresetIds = new Set();
      let engineAutoApplyFailed = false;
      const novaSessions = new Map();      // sessionId -> bound to Nexus Nova (as the host answered)
      const novaLookups = new Set();
      let novaAvailable = false;              // the host answered that production Nova can run conversations
      const novaDefaultTried = new Set();     // blank sessions the Nova default was applied to (or refused for): never retried

      function shownMode(session) {
        if (session !== void 0 && (novaSessions.get(session.id) === true || presetOf(session) === NOVA_PRESET)) return NEXUS_NOVA_OPTION;
        return session === void 0 ? fallback : displayedPreset(session, fallback);
      }

      // the host is asked once per session; a host without the integration simply has no Nova conversations
      function lookupNova(session) {
        if (session === void 0 || novaSessions.has(session.id) || novaLookups.has(session.id)) return;
        novaLookups.add(session.id);
        Promise.resolve(novaRequest(session.id)).then((data) => {
          novaSessions.set(session.id, Boolean(data && data.nova));
          novaAvailable = Boolean(data && data.available === true);
          if (!disposed && staged === void 0) void applyStaged();
        }).catch(() => {}).finally(() => novaLookups.delete(session.id));
      }

      async function load() {
        try {
        const result = await remote.agentPresets.list();
        if (disposed) return;
        if (!result.ok) {
          store.patch({ error: result.error.message || "Unable to read Nexus modes." });
          return;
        }
        const presets = result.value.presets || [];
        knownPresetIds = new Set(presets.map((preset) => preset && preset.id ? String(preset.id) : "").filter(Boolean));
        const options = presets
          .filter((preset) => SUPPORTED_MODES.has(preset.id) && preset.broken === void 0)
          .map((preset) => ({ id: preset.id, name: preset.name || preset.id, description: preset.description || "" }));
        const defaultPreset = presets.find((preset) => SUPPORTED_MODES.has(preset.id) && preset.isDefault && preset.broken === void 0);
        fallback = defaultPreset ? defaultPreset.id : options[0] ? options[0].id : "";
        const session = currentSession(scope);
        lookupNova(session);
        store.patch({
          options,
          current: staged !== void 0 ? staged : shownMode(session),
          error: options.length === 0 ? "Nexus modes are not installed." : null
        });
        } catch (error) {
          if (!disposed) store.patch({ error: error instanceof Error ? error.message : String(error) });
        }
      }

      async function persistDefault(id) {
        // DSH 0.2 pins the agent-preset registry from the generated home patch (the settings
        // namespace refuses writes), so the default for NEW sessions is saved through the
        // Nexus-owned, admission-gated route that writes nexus-settings.yaml.
        const response = await fetch("/nexus/mode-default.json", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ preset: id })
        });
        if (!response.ok) throw new Error("Failed to persist the Nexus mode (" + response.status + ").");
      }

      async function syncModel(sessionId, id, effectiveId) {
        const engine = engineState && typeof engineState.getSnapshot === "function" ? engineState.getSnapshot() : null;
        const selection = effectiveId === "aih-muse" ? engine && engine.preferredRoute : MODE_SELECTIONS[id];
        if (!selection) return;
        const directory = scope.modelDirectories.directoryFor(sessionId);
        try { await directory.load(); } catch { /* select below carries the authoritative failure */ }
        if (sameSelection(directory.store.getSnapshot().current, selection)) return;
        await directory.select(selection);
      }

      async function settleAppliedMode(session, id, effectiveId) {
        await syncModel(session.id, id, effectiveId);
        staged = void 0;
        fallback = id;
        try {
          await persistDefault(id);
          store.patch({ current: id, busy: false, error: null });
        } catch (error) {
          store.patch({
            current: id,
            busy: false,
            error: "Mode applied, but Nexus could not save it as the default: " + (error instanceof Error ? error.message : String(error))
          });
        }
      }

      async function applyStaged() {
        if (disposed || applying) return;
        const id = staged;
        if (id === void 0) {
          const session = currentSession(scope);
          lookupNova(session);
          const current = shownMode(session);
          if (current && current !== store.getSnapshot().current) store.patch({ current });
          // the Nova default: a blank conversation the host has answered for, not yet on Nova, applied once
          if (session !== void 0 && session.blank && novaAvailable && novaDefaultOn() && novaSessions.get(session.id) === false
            && presetOf(session) !== NOVA_PRESET && !novaDefaultTried.has(session.id)) {
            novaDefaultTried.add(session.id);
            staged = NEXUS_NOVA_OPTION;
            store.patch({ current: NEXUS_NOVA_OPTION });
            void applyStaged();
            return;
          }
          // Phase M3: engine-derived plane auto-application. The preferred
          // profile's engine decides the agent plane for every NEW (blank)
          // session even without an explicit mode re-selection: a muse
          // preference maps the Normal Engineering mode onto 'aih-muse'. Dual
          // preferences resolve to the mode id itself (no behavior change),
          // and a non-blank session is never reconfigured here (the engine
          // applies from the next session; the profile seat says so).
          if (!engineAutoApplyFailed && session !== void 0 && session.blank && current && SUPPORTED_MODES.has(current)) {
            const effectiveId = resolveEnginePreset(engineState, knownPresetIds, current);
            if (presetOf(session) !== effectiveId) {
              staged = current;
              void applyStaged();
            }
          }
          return;
        }
        const session = currentSession(scope);
        if (session === void 0) return;

        if (id === NEXUS_NOVA_OPTION) {
          // like a preset, Nova is applied only to a blank Session: the stage waits while an older conversation is on screen
          if (!session.blank) {
            if (novaSessions.get(session.id) === true) {
              staged = void 0;
              store.patch({ current: id, busy: false, error: null });
            }
            return;
          }
          applying = true;
          store.patch({ busy: true, error: null });
          try {
            await novaRequest(session.id, true);
            novaSessions.set(session.id, true);
            if (knownPresetIds.has(NOVA_PRESET) && presetOf(session) !== NOVA_PRESET) {
              const result = await remote.agentPresets.select(session.id, NOVA_PRESET);
              if (!result.ok) {
                // all or nothing: a conversation never stays bound to Nova while an Engineering plane still runs in it
                await novaRequest(session.id, false);
                novaSessions.set(session.id, false);
                throw new Error(result.error.message || "Failed to apply Nexus Nova.");
              }
            }
            staged = void 0;
            store.patch({ current: id, busy: false, error: null });
          } catch (error) {
            staged = void 0;
            if (!disposed) store.patch({ busy: false, current: shownMode(currentSession(scope)), error: error instanceof Error ? error.message : String(error) });
          } finally {
            applying = false;
          }
          return;
        }

        // Permanent replacement for the old upstream monkey patch: choosing a
        // mode while an older running Session is still current keeps the stage
        // alive until New Session produces (or reuses) a blank Session.
        if (!session.blank) {
          // A running Session must never be reconfigured underneath its history.
          // If it already carries this preset, the visible choice needs no work;
          // otherwise keep the stage for the blank Session that New Session creates.
          if (presetOf(session) === id) {
            staged = void 0;
            store.patch({ current: id, busy: false, error: null });
          }
          return;
        }

        // Phase M3: the MODE id the user chose is what gets persisted and
        // displayed; the AGENT PLANE applied to the blank session is the
        // engine-mapped one (muse preference → 'aih-muse').
        const effectiveId = resolveEnginePreset(engineState, knownPresetIds, id);
        applying = true;
        store.patch({ busy: true, error: null });
        try {
          if (novaSessions.get(session.id) === true || presetOf(session) === NOVA_PRESET) {
            // leaving Nova on a still-blank Session: the host removes the binding before the preset is applied
            await novaRequest(session.id, false);
            novaSessions.set(session.id, false);
          }
          if (presetOf(session) !== effectiveId) {
            const result = await remote.agentPresets.select(session.id, effectiveId);
            if (!result.ok) throw new Error(result.error.message || "Failed to apply the Nexus mode.");
          }
          engineAutoApplyFailed = false;
          await settleAppliedMode(session, id, effectiveId);
        } catch (error) {
          engineAutoApplyFailed = true;
          // The host refused the change (for example DSH 0.2.2-rc.1 rejects re-binding a session's
          // preset scope a second time). The session keeps its previous preset, so the picker must
          // show THAT truth, not the refused choice, and the stage must not retry on every update.
          staged = void 0;
          if (!disposed) {
            const actual = currentSession(scope);
            store.patch({
              busy: false,
              current: shownMode(actual),
              error: error instanceof Error ? error.message : String(error)
            });
          }
        } finally {
          applying = false;
        }
      }

      async function select(id) {
        if (!(SUPPORTED_MODES.has(id) || id === NEXUS_NOVA_OPTION) || store.getSnapshot().busy) return;
        rememberNovaDefault(id === NEXUS_NOVA_OPTION);
        const chosenFor = currentSession(scope);
        if (chosenFor !== void 0) novaDefaultTried.add(chosenFor.id);
        staged = id;
        store.patch({ current: id, error: null });
        await applyStaged();
      }

      const stopSessions = scope.sessions.list.subscribe(() => { void applyStaged(); });
      const stopSettings = scope.remote.$on("settings/document-updated", (ns) => {
        if (ns === AGENT_PRESET_SETTINGS_NS && staged === void 0) void load();
      });

      function attachEngineState(facade) {
        if (stopEngineState) {
          try { stopEngineState(); } catch { /* bridge teardown must not break mode state */ }
          stopEngineState = null;
        }
        engineState = facade && typeof facade.getSnapshot === "function" ? facade : null;
        engineAutoApplyFailed = false;
        if (engineState && typeof engineState.subscribe === "function") {
          stopEngineState = engineState.subscribe(() => {
            engineAutoApplyFailed = false;
            if (!disposed) void applyStaged();
          });
        }
        if (!disposed) void applyStaged();
      }

      return {
        store,
        load,
        select,
        attachEngineState,
        dispose: () => {
          disposed = true;
          if (stopEngineState) {
            try { stopEngineState(); } catch { /* best-effort bridge cleanup */ }
            stopEngineState = null;
          }
          stopSessions();
          stopSettings();
        }
      };
    }

    function useNovaAvailability() {
      const [availability, setAvailability] = react.useState("unknown");
      react.useEffect(() => {
        let live = true;
        try {
          fetch("/nexus/tasks/v1/hello", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ schemaVersion: 1, requestId: "mode-selector-hello", input: {} }) })
            .then((response) => response.json())
            .then((body) => { if (live) setAvailability(body && body.ok && body.data && body.data.nova && body.data.nova.enabled && body.data.nova.lifecycle ? "enabled" : "disabled"); })
            .catch(() => { if (live) setAvailability("unknown"); });
        } catch { /* availability stays unknown */ }
        return () => { live = false; };
      }, []);
      return availability;
    }

    function NexusModePicker({ useNexusMode, load, select }) {
      const state = useNexusMode((value) => value);
      const novaAvailability = useNovaAvailability();
      react.useEffect(() => { void load(); }, [load]);
      if (!state || (state.options.length === 0 && !state.error)) return null;
      return react_jsx_runtime.jsxs("div", {
        style: { display: "flex", alignItems: "center", gap: 8, minHeight: 30 },
        children: [
          react_jsx_runtime.jsx("span", {
            style: { fontSize: 11, fontWeight: 600, color: "var(--dsw-alias-label-tertiary)", letterSpacing: ".04em" },
            children: "MODE"
          }),
          react_jsx_runtime.jsx("select", {
            value: state.current,
            disabled: state.busy || state.options.length === 0,
            title: state.error || "Choose the Nexus mode for the next session",
            onChange: (event) => {
              void select(event.target.value);
            },
            style: {
              height: 30,
              maxWidth: 260,
              padding: "0 28px 0 10px",
              borderRadius: 8,
              border: "1px solid var(--dsw-alias-border-l2)",
              background: "var(--dsw-alias-bg-layer-3)",
              color: state.error ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-label-primary)",
              fontSize: 12,
              fontWeight: 600,
              cursor: state.busy ? "wait" : "pointer"
            },
            children: [...state.options.map((option) => react_jsx_runtime.jsx("option", {
              value: option.id,
              title: option.description,
              children: option.name
            }, option.id)), react_jsx_runtime.jsx("option", {
              value: NEXUS_NOVA_OPTION,
              title: "Send your request in this conversation: the Controller selects Simple, Complex or Parallel automatically, shows why, and runs Sentry verification here.",
              children: novaAvailability === "disabled" ? "Nexus Nova (not enabled on this host)" : "Nexus Nova (automatic strategy)"
            }, NEXUS_NOVA_OPTION)]
          }),
          state.busy ? react_jsx_runtime.jsx("span", {
            style: { fontSize: 10, color: "var(--dsw-alias-label-tertiary)" },
            children: "Applying…"
          }) : null,
          state.error ? react_jsx_runtime.jsx("span", {
            style: { maxWidth: 280, fontSize: 10, color: "var(--dsw-alias-state-error-primary)" },
            children: state.error
          }) : null
        ]
      });
    }

    // DSH 0.2.x workspace-transition composer guard (replaces the retired 0.1.x
    // compiled-bundle patch). Selecting a workspace is asynchronous: until
    // uiWorkspace.openWorkspace() settles, the chip shows the TARGET workspace
    // while the composer is still bound to the CURRENT session, so a fast submit
    // would execute in the wrong workspace. Upstream 0.2.2 keeps that pending
    // state private to the conversation component, so the only observable seam is
    // the public openWorkspace() call itself. This wraps that one method on the
    // uiWorkspace service instance (version-locked: it refuses to wrap anything but
    // a function with the 0.2.x signature) and raises a supported composer block
    // (ctx.conversation.blocks) on every known session for the bounded window.
    //   - exact bindings: no session accepts input while ANY pick is in flight, so
    //     a message can never reach a session whose workspace is not the displayed one;
    //   - stale-state rejection: each pick takes a monotonically increasing token;
    //     only the newest pick may clear the block, a superseded pick settling late
    //     cannot unblock a newer pending pick;
    //   - fail closed: the block is cleared in `finally` (success, rejection and
    //     supersession alike) and also when the guard is disposed.
    const WORKSPACE_GUARD_REASON = "Switching workspace… the composer unlocks when the selected workspace's session is open.";
    function createWorkspaceTransitionGuard({ uiWorkspace, blocks, sessions, reason = WORKSPACE_GUARD_REASON }) {
      // An unsupported host shape cannot be guarded. It is NEVER silent: the guard
      // reports status "unavailable" with the reason (logged by apply() and published
      // on the nexusWorkspaceGuard service) so the gap is observable and testable.
      const unavailable = (why) => ({ status: "unavailable", reason: why, dispose() {}, pending: () => false });
      if (!uiWorkspace || typeof uiWorkspace.openWorkspace !== "function") return unavailable("uiWorkspace.openWorkspace is not a function");
      if (!blocks || typeof blocks.set !== "function") return unavailable("conversation.blocks.set is not a function");
      if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== "function") return unavailable("sessions.list.getSnapshot is not a function");
      const original = uiWorkspace.openWorkspace;
      let token = 0;
      let latest = 0;
      let active = false;
      const blocked = new Set();
      const knownIds = () => {
        const snapshot = sessions && sessions.list ? sessions.list.getSnapshot() : undefined;
        return snapshot && snapshot.byId ? Object.keys(snapshot.byId) : [];
      };
      const raise = () => {
        for (const id of knownIds()) {
          if (blocked.has(id)) continue;
          blocked.add(id);
          blocks.set(id, { reason });
        }
      };
      const release = () => {
        for (const id of [...blocked]) blocks.set(id, undefined);
        blocked.clear();
      };
      let unsubscribe = () => {};
      if (sessions && sessions.list && typeof sessions.list.subscribe === "function") {
        // Sessions created while a pick is pending are blocked too.
        unsubscribe = sessions.list.subscribe(() => { if (active) raise(); });
      }
      uiWorkspace.openWorkspace = function guardedOpenWorkspace(...args) {
        const mine = ++token;
        latest = mine;
        active = true;
        raise();
        let result;
        try { result = original.apply(this, args); } catch (error) { result = Promise.reject(error); }
        return Promise.resolve(result).finally(() => {
          if (latest !== mine) return;
          active = false;
          release();
        });
      };
      return {
        status: "active",
        pending: () => active,
        dispose() {
          unsubscribe();
          if (uiWorkspace.openWorkspace && uiWorkspace.openWorkspace.name === "guardedOpenWorkspace") uiWorkspace.openWorkspace = original;
          active = false;
          release();
        }
      };
    }

    const inject = ["slots"];
    function apply(ctx) {
      ctx.inject(["uiWorkspace", "conversation", "sessions"], (scope) => {
        const guard = createWorkspaceTransitionGuard({ uiWorkspace: scope.uiWorkspace, blocks: scope.conversation && scope.conversation.blocks, sessions: scope.sessions });
        if (guard.status !== "active") console.error("Nexus workspace-transition guard UNAVAILABLE: " + guard.reason);
        scope.provide("nexusWorkspaceGuard", { status: guard.status, reason: guard.reason || null, pending: guard.pending });
        scope.effect(() => guard.dispose, "nexus-mode-selector: workspace-transition composer guard");
      });
      ctx.inject([
        "slots",
        "sessions",
        "modelDirectories",
        "remote",
        // DSH 0.2.x: each Remote namespace is its own injectable service.
        "remote.agentPresets",
        "remote.settings"
      ], (scope) => {
        const controller = createModeController(scope);
        // Phase M2.1 (TASK-0038): publish this picker's authoritative client
        // state as the shared `nexusModeState` cordis service. `current` is
        // the STABLE agent-preset id ("aih-engineering") —
        // never a display label and never a model id — so the controller's
        // composer seat classifies the pre-session (hero) posture from the
        // exact state this picker renders, including a mode change staged
        // before any session exists (the store patches synchronously on
        // select). The facade is deliberately tiny (getSnapshot/subscribe);
        // the store above remains the single source of truth.
        scope.provide("nexusModeState", {
          getSnapshot: () => controller.store.getSnapshot(),
          subscribe: (listener) => controller.store.subscribe(listener),
        });
        // Phase M3 (TASK-0040): consume the controller's shared engine
        // mapping (preferred profile engine → internal agent preset). The
        // controller row boots before this plugin, so the service is already
        // provided when this inject runs; if the controller is absent the
        // mapping stays null and every mode resolves to itself (pre-M3).
        ctx.inject(["nexusEngineState"], (engineScope) => {
          controller.attachEngineState(engineScope.nexusEngineState);
        });
        scope.effect(() => controller.dispose, "nexus-mode-selector: controller lifecycle");
        scope.slots.inject("conversation.hero.agentPreset", () => scope.slots.register({
          name: "conversation.hero.agentPreset",
          priority: -100,
          label: "Nexus mode",
          inject: () => ({
            hooks: { nexusMode: controller.store },
            load: controller.load,
            select: controller.select
          })
        }, NexusModePicker));
      });
    }

    exports.apply = apply;
    exports.createWorkspaceTransitionGuard = createWorkspaceTransitionGuard;
    exports.inject = inject;
    exports.MODE_SELECTIONS = MODE_SELECTIONS;
    exports.presetOf = presetOf;
    exports.sameSelection = sameSelection;
    exports.resolveEnginePreset = resolveEnginePreset;
    exports.createModeController = createModeController;
    exports.NEXUS_NOVA_OPTION = NEXUS_NOVA_OPTION;
    return module.exports;
  }
});
