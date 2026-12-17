// M4 section 5.2 and M4-C16: two tokens per runtime. The hook token rides only in Kairos-owned
// hook argv, the report token only in KAIROS_REPORT_TOKEN. Only their SHA-256 hashes are stored
// (M5 section 4.2), set in the transaction that starts the generation and nulled when it ends.
// KSP's hello asks synchronously, so kairosd keeps hash -> binding in memory, rebuilt from the
// `sessions` rows at startup and kept in step with every launch and every ended generation.
import { createHash, randomBytes } from "node:crypto";
import type { RuntimeBinding } from "../ksp/handlers.js";
import type { RuntimeTokenSource } from "../ksp/identity.js";

export interface MintedTokens {
  hook: string;
  report: string;
  hook_hash: string;
  report_hash: string;
}

export const tokenHash = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

/** 256 bits each, lowercase hex: the form `resolveLaunch` requires for a hook token. */
export function mintTokens(random: (n: number) => Buffer = randomBytes): MintedTokens {
  const hook = random(32).toString("hex");
  const report = random(32).toString("hex");
  if (hook === report) throw new Error("the two runtime tokens must differ");
  return { hook, report, hook_hash: tokenHash(hook), report_hash: tokenHash(report) };
}

export interface DurableTokenRow {
  session_id: string;
  runtime_epoch: number;
  task_id: string;
  agent_id: string;
  hook_token_hash: string | null;
  report_token_hash: string | null;
}

type Runtime = Omit<RuntimeBinding, "kind">;

export class RuntimeTokenCache implements RuntimeTokenSource {
  readonly #byHash = new Map<string, RuntimeBinding>();
  /** session_id -> the hashes it holds, so one generation's end drops both. */
  readonly #bySession = new Map<string, string[]>();

  runtimeToken(sha256: string): RuntimeBinding | null {
    return this.#byHash.get(sha256) ?? null;
  }

  /** The live runtime's two hashes. Replaces whatever the session held before. */
  bind(runtime: Runtime, hashes: { hook: string; report: string }): void {
    this.drop(runtime.session_id);
    this.#byHash.set(hashes.hook, { kind: "hook", ...runtime });
    this.#byHash.set(hashes.report, { kind: "report", ...runtime });
    this.#bySession.set(runtime.session_id, [hashes.hook, hashes.report]);
  }

  /** The generation ended (or the launch failed): both tokens stop authenticating at once. */
  drop(sessionId: string): void {
    for (const hash of this.#bySession.get(sessionId) ?? []) this.#byHash.delete(hash);
    this.#bySession.delete(sessionId);
  }

  /** Startup: exactly the rows whose hashes are set; anything else is gone. */
  rebuild(rows: readonly DurableTokenRow[]): void {
    this.#byHash.clear();
    this.#bySession.clear();
    for (const row of rows) {
      if (row.hook_token_hash === null || row.report_token_hash === null) continue;
      this.bind({ task_id: row.task_id, agent_id: row.agent_id, session_id: row.session_id, runtime_epoch: row.runtime_epoch }, { hook: row.hook_token_hash, report: row.report_token_hash });
    }
  }

  get size(): number {
    return this.#byHash.size;
  }
}
