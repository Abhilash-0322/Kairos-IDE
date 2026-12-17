// TEST ONLY. A storage handler module the analytics suites load beside @kairos/domain's and
// @kairos/analytics' own modules: a seed of projects, tasks, agents, workspaces and sessions,
// a raw SQL handler (so tests can aim writes at the triggers), and raw reads.

/** Seeds `tasks` tasks with `agents` agents each; every agent has one session (epoch 1). */
function seed(tx, { tasks = 1, agents = 1, provider = "codex" } = {}) {
  const now = tx.now();
  const project = tx.newId();
  tx.run("INSERT INTO projects (id, name, created_at) VALUES (?, 'Analytics', ?)", project, now);
  const repo = tx.newId();
  tx.run("INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at) VALUES (?, 'm', ?, ?, ?)", repo, `/r/${repo}/.git`, `/r/${repo}`, now);
  const out = { project_id: project, tasks: [] };
  for (let t = 0; t < tasks; t += 1) {
    const task = tx.newId();
    tx.run("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, 'T', 'in-progress', ?, ?, ?)", task, project, `ANL-${task.slice(-8)}`, String(t).padStart(4, "0"), now, now);
    const entry = { task_id: task, agents: [] };
    for (let a = 0; a < agents; a += 1) {
      const agent = tx.newId();
      tx.run("INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", agent, task, provider, now, now);
      const ws = tx.newId();
      tx.run(
        "INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, ?, ?, 'linked', 'm', ?, 'ready', ?, ?)",
        ws,
        repo,
        task,
        `/r/${repo}/.worktrees/${agent}`,
        now,
        now,
      );
      tx.run("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)", agent, ws, now);
      const session = tx.newId();
      const runtime = tx.newId();
      tx.run(
        "INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 'running', ?, ?)",
        session,
        task,
        agent,
        ws,
        runtime,
        now,
        now,
      );
      entry.agents.push({ agent_id: agent, session_id: session, runtime_id: runtime });
    }
    out.tasks.push(entry);
  }
  return out;
}

export const handlers = {
  "test.seed": seed,
  "test.sql": (tx, { sql, params = [] }) => tx.run(sql, ...params).changes,
  "test.mint": (tx, { n }) => Array.from({ length: n }, () => tx.newId()),
};

export const queries = {
  "test.all": (db, { sql, params = [] }) => db.all(sql, ...params),
};
