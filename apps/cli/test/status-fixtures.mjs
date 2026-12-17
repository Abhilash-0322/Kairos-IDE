// Stable additive task snapshot contract. No daemon/provider state is inferred here.
export const TASK = "0193a6f0-7c1e-7201-9b3c-4d5e6f708101";
export const SESSION = "0193a6f0-7c1e-7201-9b3c-4d5e6f708102";
export const RUNTIME = "0193a6f0-7c1e-7201-9b3c-4d5e6f708103";
export const COMPLETION = "0193a6f0-7c1e-7201-9b3c-4d5e6f708104";
export const KEY = { session_id: SESSION, runtime_epoch: 2 };
export const NOW = Date.parse("2026-11-20T01:00:10.000Z");

export const status = (extra = {}) => ({
  state: "waiting_input", activity: "known", source: "hook", channel: "codex:hook:Stop",
  since: "2026-11-20T01:00:00.000Z", confirmed_at: "2026-11-20T01:00:00.000Z",
  stale: false, provider_state: null, corroboration: "unverified", ended: null, exit_code: null, completion: null,
  wait_reason: (extra.state ?? "waiting_input") === "waiting_input" ? "turn_end" : null,
  ...extra,
});

export const agent = (extra = {}) => ({
  agent_id: "0193a6f0-7c1e-7201-9b3c-4d5e6f708105", task_id: TASK, provider: "codex", provider_session_id: "provider-conversation",
  runtime: null, status_runtime: { ...KEY, runtime_id: RUNTIME }, status: status(), attention: [], latest_completion: null,
  ...extra,
});

export const snapshot = (agents = [agent()]) => ({ task: {
  task_id: TASK, project_id: "0193a6f0-7c1e-7201-9b3c-4d5e6f708106", title: "Status fixture", status: "open", order_key: "a0", revision: 1,
  agents, attention: [],
} });

export const completion = (extra = {}) => ({
  completion_id: COMPLETION, session_id: SESSION, runtime_id: RUNTIME, claimed_outcome: "validation passed", verified: true, failing_rules: [],
  validation_artifacts: [{ ok: true, path: "evidence/normalized.json" }], ...extra,
});
