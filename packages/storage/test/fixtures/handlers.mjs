// Test-only handler module. Real handlers come from M8, M9, and M1 packages (M5 section 5.1).
// These write the same shapes those owners will: state row, then events, then (by the worker) receipt.

const MACHINE = "machine-test";

export const handlers = {
  "project.create"(tx, { id, name }) {
    tx.run("INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)", id, name, tx.now());
    tx.appendEvent("project.created", { type: "project", id }, { name });
    return { id };
  },

  "task.create"(tx, { id, project_id, key, title }) {
    const now = tx.now();
    tx.run(
      "INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, 'backlog', ?, ?, ?)",
      id,
      project_id,
      key,
      title,
      key,
      now,
      now,
    );
    tx.appendEvent("task.created", { type: "task", id }, { key, title });
    return { id, revision: 0 };
  },

  "task.rename"(tx, { id, title }) {
    const revision = tx.expectRevision("tasks", id);
    tx.run("UPDATE tasks SET title = ?, revision = revision + 1, updated_at = ? WHERE id = ?", title, tx.now(), id);
    tx.appendEvent("task.renamed", { type: "task", id }, { title });
    return { id, revision: revision + 1 };
  },

  /** A domain refusal with details, shaped like E_SPAWN_CONFLICT (section 5.3). */
  "test.refuse_with_details"(tx, args) {
    throw Object.assign(new Error("another spawn holds the session"), { code: "E_SPAWN_CONFLICT", details: { session_id: args.session_id, epoch: 3 } });
  },

  /** Fails after writing state, to prove rollback leaves nothing behind. */
  "task.create_then_fail"(tx, args) {
    handlers["task.create"](tx, args);
    throw Object.assign(new Error("handler refused after its write"), { code: "E_TEST_REFUSED" });
  },

  /**
   * P1 shape (M5 section 6.3 rule 1): one transaction holds agent, workspace, assignment, session,
   * and the agent.launch parent with a session.spawn child. The parent carries the command.
   */
  "launch.intent"(tx, { agent_id, task_id, repository_id, workspace_id, session_id, runtime_id, path }, ) {
    const now = tx.now();
    const meta = tx.commandMeta;
    if (tx.get("SELECT 1 FROM repositories WHERE id = ?", repository_id) === undefined) {
      tx.run(
        "INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at) VALUES (?, ?, ?, ?, ?)",
        repository_id,
        MACHINE,
        `${path}/.git`,
        path,
        now,
      );
    }
    tx.run("INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES (?, ?, 'generic', ?, ?)", agent_id, task_id, now, now);
    tx.run(
      `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, branch, state, created_at, updated_at)
       VALUES (?, ?, ?, 'linked', ?, ?, ?, 'ready', ?, ?)`,
      workspace_id,
      repository_id,
      task_id,
      MACHINE,
      `${path}/.worktrees/${agent_id}`,
      `focus/${agent_id}`,
      now,
      now,
    );
    tx.run("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)", agent_id, workspace_id, now);
    tx.run(
      `INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 'starting', ?, ?)`,
      session_id,
      task_id,
      agent_id,
      workspace_id,
      runtime_id,
      now,
      now,
    );
    const parent = tx.openOperation("agent.launch", agent_id, { agent_id, session_id }, { task_id, command_id: meta.command_id });
    const child = tx.openOperation("session.spawn", session_id, { session_id, epoch: 1, runtime_id }, { task_id, parent_id: parent });
    tx.appendEvent("agent.created", { type: "agent", id: agent_id }, { task_id }, { operation_id: parent });
    tx.appendEvent("session.created", { type: "session", id: session_id }, { agent_id }, { operation_id: child });
    return { parent, child };
  },

  "launch.applying"(tx, { parent, child }) {
    tx.advanceOperation(child, "applying", { step: "spawn" });
    tx.advanceOperation(parent, "applying", { step: "session.spawn" });
    return null;
  },

  "launch.spawned"(tx, { child, session_id }) {
    tx.advanceOperation(child, "applied", { outcome: { spawned: true } });
    tx.run("UPDATE sessions SET state = 'running', revision = revision + 1, updated_at = ? WHERE id = ?", tx.now(), session_id);
    tx.appendEvent("runtime.started", { type: "session", id: session_id }, { epoch: 1 }, { operation_id: child });
    return null;
  },

  "launch.finish"(tx, { parent, agent_id, session_id }) {
    tx.advanceOperation(parent, "applied", { outcome: { session_id } });
    const result = { agent_id, session_id, state: "running" };
    tx.finishCommand(parent, result);
    tx.appendEvent("agent.launched", { type: "agent", id: agent_id }, { session_id }, { operation_id: parent });
    return result;
  },

  /** Raw SQL for constraint fixtures (M5-C6); never in a real handler module. */
  "test.exec"(tx, { sql, params = [] }) {
    return tx.run(sql, ...params).changes;
  },

  "test.open_operation"(tx, { kind, resource_id, payload }) {
    return tx.openOperation(kind, resource_id, payload);
  },

  "test.advance"(tx, { id, phase, payload_patch }) {
    tx.advanceOperation(id, phase, payload_patch === undefined ? {} : { payload_patch });
    return null;
  },
};

export const queries = {
  /** Reads a task's title twice. Between the reads it tells the test (gate[0]) and waits for it (gate[1]). */
  "task.title_twice"(db, { id, gate }) {
    const title = () => db.get("SELECT title FROM tasks WHERE id = ?", id).title;
    const first = title();
    Atomics.store(gate, 0, 1);
    Atomics.wait(gate, 1, 0, 10_000);
    return [first, title()];
  },

  "task.get"(db, { id }) {
    return db.get("SELECT * FROM tasks WHERE id = ?", id) ?? null;
  },
  "events.for"(db, { aggregate_id }) {
    return db.all("SELECT seq, type, command_id, operation_id FROM events WHERE aggregate_id = ? ORDER BY seq", aggregate_id);
  },
  "count"(db, { table }) {
    if (!/^[a-z_]+$/.test(table)) {
      throw new Error("bad table");
    }
    return db.get(`SELECT count(*) AS n FROM ${table}`).n;
  },
};
