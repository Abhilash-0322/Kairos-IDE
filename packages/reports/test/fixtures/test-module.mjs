// TEST ONLY. Seeds a project with tasks, agents, sessions, completions, attention, and usage rows
// for the M11 suites, plus raw SQL and reads. `canary` is written into every free-text column a
// report must never copy (attention summaries, agent activity, completion outcomes, prompts).
function seed(tx, { at, canary = "CANARY-7f3e", provider = "claude" }) {
  const project = tx.newId();
  tx.run("INSERT INTO projects (id, name, created_at) VALUES (?, 'Reports', ?)", project, at);
  const repo = tx.newId();
  tx.run("INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at) VALUES (?, 'm', ?, ?, ?)", repo, `/r/${repo}/.git`, `/r/${repo}`, at);
  const task = tx.newId();
  tx.run("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, 'REP-001', 'Build reports', 'in-progress', '0001', ?, ?)", task, project, at, at);
  const agent = tx.newId();
  tx.run("INSERT INTO agents (id, task_id, provider, provider_session_id, title, stage, activity, created_at, updated_at) VALUES (?, ?, ?, 'prov-session-1', 'Reports lane', 'implementation', ?, ?, ?)", agent, task, provider, `doing ${canary}`, at, at);
  const ws = tx.newId();
  tx.run("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, ?, ?, 'linked', 'm', ?, 'ready', ?, ?)", ws, repo, task, `/r/${repo}/w`, at, at);
  tx.run("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)", agent, ws, at);
  const session = tx.newId();
  const runtime = tx.newId();
  tx.run("INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 'running', ?, ?)", session, task, agent, ws, runtime, at, at);
  for (const [verified, review] of [[1, "accepted"], [0, "pending"]]) {
    tx.run(
      `INSERT INTO completions (id, agent_id, session_id, runtime_id, claimed_outcome, validation_artifacts_json, remaining_risks_json, observed_json, verified, review_state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '["a.txt"]', '[]', '{}', ?, ?, ?, ?)`,
      tx.newId(), agent, session, runtime, `claimed ${canary}`, verified, review, at + 1000, at + 1000,
    );
  }
  const seq = tx.appendEvent("agent.status", { type: "agent", id: agent }, {});
  tx.run(
    `INSERT INTO attention (id, scope, agent_id, task_id, session_id, runtime_id, kind, dedupe_key, summary, source, channel, raised_at, status_event_seq, updated_at)
     VALUES (?, 'agent', ?, ?, ?, ?, 'question', ?, ?, 'hook', 'test', ?, ?, ?)`,
    tx.newId(), agent, task, session, runtime, `d-${agent}`, `needs ${canary}`, at + 2000, seq, at + 2000,
  );
  const usage = (id, component, chars, input, output, cached) =>
    tx.run(
      `INSERT INTO usage_events (id, revision, ts, source, component, provider, model, task_id, run_id, scope, characters, estimated_input_tokens, estimate_method,
         actual_input_tokens, actual_output_tokens, actual_total_tokens, cached_input_tokens)
       VALUES (?, 1, ?, 'kairosd', ?, ?, 'claude-x', ?, ?, NULL, ?, ?, 'chars/4', ?, ?, NULL, ?)`,
      id, at + 3000, component, provider, task, runtime, chars, Math.ceil(chars / 4), input, output, cached,
    );
  usage(`${runtime}.launch`, "agent_launch", 4000, null, null, null);
  usage(`${runtime}.ctx`, "scoped_context", 2400, null, null, null);
  usage(`${runtime}.claude.t1`, "provider_turn", 0, 100, 50, 900);
  return { project_id: project, task_id: task, agent_id: agent, session_id: session, runtime_id: runtime };
}

export const handlers = {
  "test.seed": seed,
  "test.sql": (tx, { sql, params = [] }) => tx.run(sql, ...params).changes,
};

export const queries = {
  "test.all": (db, { sql, params = [] }) => db.all(sql, ...params),
};
