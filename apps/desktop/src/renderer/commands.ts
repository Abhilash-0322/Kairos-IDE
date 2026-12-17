// M15 section 6.5: a click mints one command_id and keeps it until a terminal
// outcome. A lost response, a dropped connection, or a retryable error retries
// with the same command_id at most once per second. E_IN_PROGRESS is never a
// failure; details.phase "review" stops retrying and shows "Needs a human".
// Only a terminal outcome re-enables the button.
// KAI-166: E_LIMIT_SESSIONS (the terminal host is full) is retryable only after
// the user ends an agent, so it is shown at once instead of retried every second.
// It wrote nothing, so a later click starts clean.
import { uuidv7 } from "./uuid.js";

export type CommandPhase =
  | { phase: "running"; label: string }
  | { phase: "review" }
  | { phase: "done"; body: Record<string, unknown> }
  | { phase: "failed"; message: string };

export class CommandError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  constructor(code: string, message: string, retryable = false, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    if (details !== undefined) this.details = details;
  }
}

/** Errors thrown across the bridge carry a code; anything else is a bug and fails terminal. */
export function asCommandError(error: unknown): CommandError {
  if (error instanceof CommandError) return error;
  const e = error as { code?: unknown; message?: unknown; retryable?: unknown; details?: Record<string, unknown> };
  if (typeof e?.code === "string") {
    return new CommandError(e.code, String(e.message ?? e.code), e.retryable === true, e.details);
  }
  return new CommandError("E_INTERNAL", String((error as Error)?.message ?? error));
}

export const COMMAND_RETRY_MS = 1_000;
/** Retryable codes that need a person to act first: shown as the outcome, never retried in a loop. */
export const WAIT_FOR_USER_CODES: ReadonlySet<string> = new Set(["E_LIMIT_SESSIONS"]);

export type CommandOptions = {
  /** Builds the body for each attempt; the command_id is fixed at the first call. */
  body: (commandId: string) => Record<string, unknown>;
  call: (type: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  type: string;
  /** The disabled-state label, such as "Launching…". */
  progressLabel: string;
  onPhase: (phase: CommandPhase) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Test hook for the minted id. */
  mintId?: () => string;
};

export async function runCommand(options: CommandOptions): Promise<CommandPhase> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const commandId = (options.mintId ?? uuidv7)();
  const finish = (phase: CommandPhase): CommandPhase => {
    options.onPhase(phase);
    return phase;
  };
  options.onPhase({ phase: "running", label: options.progressLabel });
  const requestBody = structuredClone(options.body(commandId));
  for (;;) {
    let body: Record<string, unknown>;
    try {
      body = await options.call(options.type, structuredClone(requestBody));
    } catch (error) {
      const e = asCommandError(error);
      if (e.code === "E_IN_PROGRESS") {
        if (e.details?.["phase"] === "review") return finish({ phase: "review" });
        await sleep(COMMAND_RETRY_MS); // Still open: keep waiting, never a failure.
        continue;
      }
      if ((e.retryable && !WAIT_FOR_USER_CODES.has(e.code)) || e.code === "E_DAEMON_UNAVAILABLE") {
        await sleep(COMMAND_RETRY_MS);
        continue;
      }
      return finish({ phase: "failed", message: `${e.code}: ${e.message}` });
    }
    return finish({ phase: "done", body });
  }
}
