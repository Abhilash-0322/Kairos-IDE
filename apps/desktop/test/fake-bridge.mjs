// A fake KairosBridge for tests: scriptable ksp.call responses and a manual
// event channel, with a call log so tests can assert no request happened
// without an event (M16-C4).
export class FakeBridge {
  constructor() {
    this.calls = [];
    this.handlers = new Map();
    this.listeners = new Set();
    this.loadIds = 0;
    this.daemonStatus = { state: "ready", remediation: null };
  }

  get daemon() {
    return {
      status: async () => this.daemonStatus,
      ensureStarted: async () => this.daemonStatus,
    };
  }

  get security() {
    return { report: async () => ({}) };
  }

  get ksp() {
    return {
      call: async (type, body) => {
        this.calls.push({ type, body });
        const handler = this.handlers.get(type);
        if (handler === undefined) throw Object.assign(new Error(`${type}: no fake handler`), { code: "E_UNKNOWN_TYPE" });
        const result = await handler(body, this.calls.length);
        if (result instanceof Error) throw result;
        return result;
      },
      beginLoad: async () => {
        this.calls.push({ type: "event.subscribe", body: { after: null, types: null } });
        // subscribed: false models a kairosd without event.subscribe (degraded mode).
        return { load_id: `load-${++this.loadIds}`, ...(this.subscribed === undefined ? {} : { subscribed: this.subscribed }) };
      },
      onEvent: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      openTerminal: async () => {
        throw new Error("no terminal in the fake");
      },
    };
  }

  /** Respond to a ksp type; fn may return a body or an Error to throw. */
  on(type, fn) {
    this.handlers.set(type, fn);
  }

  emit(msg) {
    for (const listener of this.listeners) listener(msg);
  }

  event(loadId, type, body) {
    this.emit({ kind: "event", load_id: loadId, event: { v: 1, kind: "evt", type, body } });
  }

  reloadRequired(loadId, reason) {
    this.emit({ kind: "reload_required", load_id: loadId, reason });
  }

  callsOf(type) {
    return this.calls.filter((c) => c.type === type);
  }
}

export const PROJECT = { project_id: "p1", name: "Kairos" };

export function statusView(overrides = {}) {
  return {
    state: "running",
    activity: "known",
    source: "hook",
    channel: "hook",
    since: "2026-11-21T00:00:00.000Z",
    confirmed_at: "2026-11-21T00:00:00.000Z",
    stale: false,
    provider_state: null,
    corroboration: "corroborated",
    ended: null,
    exit_code: null,
    completion: null,
    wait_reason: (overrides.state ?? "running") === "waiting_input" ? "turn_end" : null,
    ...overrides,
  };
}

export function taskView(overrides = {}) {
  return {
    task_id: "t1",
    project_id: "p1",
    title: "Task one",
    status: "in-progress",
    order_key: "a0",
    revision: 1,
    ...overrides,
  };
}

export function agentView(overrides = {}) {
  return {
    agent_id: "a1",
    task_id: "t1",
    provider: "codex",
    provider_session_id: null,
    runtime: { session_id: "s1", runtime_epoch: 1 },
    status: statusView(),
    ...overrides,
  };
}
