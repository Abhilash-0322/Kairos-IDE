// Test-only storage handlers for scoped-data.test.mjs: raw reads and the rebuild drop. Loaded by
// the storage writer and reader workers through `handlerModules`, never by production code.
export const handlers = {
  "test.scoped_data.drop": (tx) => ({ dropped: tx.run("DELETE FROM scoped_data").changes }),
  "test.scoped_data.insert": (tx, row) => {
    tx.run(
      "INSERT INTO scoped_data (path, ordinal, scope, target_id, project_id, task_id, fact, source, placer_id, placed_at, byte_cost, first_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      row.path, row.ordinal, row.scope, row.target_id, row.project_id ?? null, row.task_id ?? null, row.fact, row.source, row.placer_id, row.placed_at, row.byte_cost, row.first_seen_at,
    );
    return {};
  },
  "test.identity.rekey": (tx, { project, taskId, from, to }) => {
    tx.run("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)", project, "Alpha");
    tx.run("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, 't', 'open', 'a', 1, 1)", taskId, project, from);
    tx.run("INSERT INTO task_key_aliases (key, task_id, created_at) VALUES (?, ?, 1)", from, taskId);
    // As project.update does: M21's rename context, key_epoch + 1 and renamed_from (0024, 0029).
    const rename = () => tx.run("UPDATE tasks SET key = ?, renamed_from = ?, key_epoch = key_epoch + 1 WHERE id = ?", to, from, taskId);
    if (tx.sync) tx.sync.renaming(rename); else rename();
    return {};
  },
  // Identity rows the fact links resolve against (columns of migration 0001).
  "test.identity.insert": (tx, { project, task }) => {
    tx.run("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)", project, "Alpha");
    if (task) tx.run("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, 't', 'open', 'a', 1, 1)", task.id, project, task.key);
    return {};
  },
};
export const queries = {
  "test.scoped_data.rows": (db) => db.all("SELECT * FROM scoped_data ORDER BY path, ordinal"),
  "test.scoped_data.fk": (db) => db.all("PRAGMA foreign_key_check"),
  "test.scoped_data.integrity": (db) => db.all("PRAGMA integrity_check"),
};
