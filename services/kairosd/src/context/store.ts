// Storage handler module for the Context group (M6 section 7). It runs inside the storage writer
// and reader workers, so it imports nothing from kairosd. `data.place` and `data.ensure` are
// Mutations: their result is saved through storage's ordinary `command` path, so the
// command_receipts row is what makes a retry with the same command_id replay (M4 section 7).
// The file write itself happens before this command, under M6 section 4.3's write discipline.

/** Pass this in `openStorage`'s `handlerModules` beside the context file index module. */
export const PLACEMENT_HANDLER_MODULE = new URL("./store.js", import.meta.url).href;
export const RECORD_COMMAND = "context.record_result";
export const PLACEMENT_USAGE_QUERY = "context.placement_usage";
export const USER_PROMPT_APPEND = "context.user_prompt_append";
export const USER_PROMPTS_QUERY = "context.user_prompts";

interface QueryDb {
  all(sql: string, ...params: unknown[]): unknown[];
}

interface RunTx {
  run(sql: string, ...params: unknown[]): unknown;
}

type UserPromptRow = {
  id: string; session_id: string; runtime_epoch: number; agent_id: string; task_id: string; project_id: string;
  provider: string; received_at: number; sha256: string; bytes: number; truncated: boolean; text: string;
};

export const handlers = {
  /** Commits the receipt for a context mutation whose effect is on disk. No domain row changes. */
  [RECORD_COMMAND](_tx: unknown, args: { result: unknown }): unknown {
    return args.result;
  },
  /** One stored user prompt (the pending user-prompts migration). The table's CHECKs bound bytes and hash shape. */
  [USER_PROMPT_APPEND](tx: RunTx, row: UserPromptRow): { id: string } {
    tx.run(
      `INSERT INTO user_prompts (id, session_id, runtime_epoch, agent_id, task_id, project_id, provider, received_at, sha256, bytes, truncated, text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id, row.session_id, row.runtime_epoch, row.agent_id, row.task_id, row.project_id, row.provider,
      row.received_at, row.sha256, row.bytes, row.truncated ? 1 : 0, row.text,
    );
    return { id: row.id };
  },
};

export const queries = {
  /** Stored prompts of one task, oldest first (QA and the extraction lane read these). */
  [USER_PROMPTS_QUERY](db: QueryDb, raw: unknown): unknown[] {
    const p = (raw ?? {}) as { task_id?: unknown; limit?: unknown };
    const limit = Math.min(Math.max(Number(p.limit ?? 100), 1), 1000);
    return db.all("SELECT * FROM user_prompts WHERE task_id = ? ORDER BY received_at, id LIMIT ?", p.task_id, limit);
  },
  /** The M10 section 5 rule 5 rows, newest last. Counts and IDs only; no fact text is stored. */
  [PLACEMENT_USAGE_QUERY](db: QueryDb, raw: unknown): unknown[] {
    const limit = Math.min(Math.max(Number((raw as { limit?: unknown } | undefined)?.limit ?? 100), 1), 1000);
    return db.all(
      `SELECT id, revision, ts, source, component, task_id, scope, characters, estimated_input_tokens, component_detail_json
         FROM usage_events WHERE component = 'scoped_placement' ORDER BY ts, id LIMIT ?`,
      limit,
    );
  },
};
