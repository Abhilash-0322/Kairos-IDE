// The Context group's CLI pieces (M6 section 7; M4 Context rows): scoped-fact
// placement (`data.place`), scope-file setup (`data.ensure`), and fact reads
// (`context.read`). Pure helpers live here; cli.ts wires them to KSP, as it
// does bodies.ts and render.ts. Inside an agent's tool shell the report token
// (KAIROS_REPORT_TOKEN) authenticates role `hook`, and `--target` defaults to
// the agent's own task or project (M4 section 5.2).
import { UsageError } from "./args.js";
import type { Connection, RuntimeAuth } from "./connect.js";
import { EXIT, type ExitCode } from "./errors.js";

export const SCOPES = ["user", "project", "task"] as const;
export type Scope = (typeof SCOPES)[number];

/** What a bound agent connection learns about itself from `task.list`. */
export type AgentIdentity = { task_id: string; project_id: string; key: string };

export function scopeOf(raw: string | undefined): Scope {
  if (raw === undefined) throw new UsageError("--scope is required: user, project, or task");
  if (!(SCOPES as readonly string[]).includes(raw)) throw new UsageError(`--scope must be user, project, or task, got ${JSON.stringify(raw)}`);
  return raw as Scope;
}

/** The report token from an agent's environment, or null outside an agent's tool shell. */
export function reportAuth(env: NodeJS.ProcessEnv): RuntimeAuth | null {
  const token = env["KAIROS_REPORT_TOKEN"];
  return token === undefined || token === "" ? null : { role: "hook", token };
}

/**
 * The target ID for a scope (M6 section 3, target rules): `user` is the literal
 * `user`; a project is its project ID; a task is its key, which names its
 * `tasks/<KEY>/data.md` file. `identity` supplies the defaults in an agent's shell.
 */
export function targetFor(scope: Scope, given: string | undefined, identity: AgentIdentity | null): string {
  if (scope === "user") {
    if (given !== undefined && given !== "user") throw new UsageError(`--scope user takes no --target other than "user", got ${JSON.stringify(given)}`);
    return "user";
  }
  if (given !== undefined) {
    if (given.trim() === "") throw new UsageError("--target must not be empty");
    return given;
  }
  if (identity !== null) return scope === "project" ? identity.project_id : identity.key;
  throw new UsageError(`--scope ${scope} needs --target <${scope === "project" ? "project_id" : "task key"}> outside an agent's tool shell (KAIROS_REPORT_TOKEN unset)`);
}

/** The agent's own task and project, from a `hook` connection bound to its runtime. */
export async function agentIdentity(connection: Connection): Promise<AgentIdentity> {
  const page = await connection.call("task.list", { limit: 1 });
  const task = (page["tasks"] as Record<string, unknown>[] | undefined)?.[0];
  if (task === undefined || typeof task["task_id"] !== "string" || typeof task["project_id"] !== "string" || typeof task["key"] !== "string") {
    throw new UsageError("kairosd returned no task for this agent's report token; pass --target");
  }
  return { task_id: task["task_id"], project_id: task["project_id"], key: task["key"] };
}

/** The `data.place` body without command_id (M6 section 7). The text goes as given: kairosd's validate stage trims and judges it. */
export function placeBody(scope: Scope, target: string, text: string): Record<string, unknown> {
  return { scope, target_id: target, text };
}

const show = (value: unknown) => (value === null || value === undefined ? "none" : String(value));

/** True when a placement receipt ended in a stored line: placed, or already there. */
export function placementSucceeded(receipt: Record<string, unknown>): boolean {
  return receipt["outcome"] === "placed" || receipt["outcome"] === "duplicate";
}

/** The exit code for a delivered placement receipt: a rejected or failed fact is a receipted failure. */
export function placementExit(receipt: Record<string, unknown>): ExitCode {
  return placementSucceeded(receipt) ? EXIT.ok : EXIT.failed;
}

/** The lines a person reads first from a M6 section 4.4 PlacementReceipt. */
export function placementLines(receipt: Record<string, unknown>): string[] {
  const lines = [
    `outcome     ${show(receipt["outcome"])}`,
    `code        ${show(receipt["code"])}`,
    `scope       ${show(receipt["scope"])}`,
    `target      ${show(receipt["target_id"])}`,
    `path        ${show(receipt["path"])}`,
    `added       ${show(receipt["added"])}`,
  ];
  if (typeof receipt["file_bytes"] === "number") lines.push(`bytes       ${receipt["file_bytes"]} of ${show(receipt["limit_bytes"])}`);
  if (receipt["reason"] !== null && receipt["reason"] !== undefined) lines.push(`reason      ${String(receipt["reason"])}`);
  if (typeof receipt["stage"] === "string" && !placementSucceeded(receipt)) lines.push(`stage       ${receipt["stage"]}`);
  if (typeof receipt["receipt_id"] === "string") lines.push(`receipt_id  ${receipt["receipt_id"]}`);
  return lines;
}

export function ensureLines(body: Record<string, unknown>): string[] {
  const list = (key: string) => (Array.isArray(body[key]) ? (body[key] as unknown[]).map(String) : []);
  const created = list("created");
  const existing = list("existing");
  return [`created     ${created.length}`, ...created.map((p) => `  + ${p}`), `existing    ${existing.length}`, ...existing.map((p) => `  = ${p}`)];
}

/** `context.read` for a person: the file's identity, then its lines verbatim. */
export function contextText(scope: Scope, target: string, body: Record<string, unknown>): string {
  const lines = Array.isArray(body["lines"]) ? (body["lines"] as unknown[]).map(String) : [];
  const facts = lines.filter((line) => /^- .+/.test(line)).length;
  const head = [
    `context.read ${scope} ${target}`,
    `  path        ${show(body["path"])}`,
    `  bytes       ${show(body["bytes"])} of ${show(body["limit_bytes"])}`,
    `  sha256      ${show(body["sha256"])}`,
    `  facts       ${facts} (of ${lines.length} line${lines.length === 1 ? "" : "s"})`,
  ];
  // KAI-240: kairosd's own sentence, the same one the app shows.
  const full = body["full"] as { text?: unknown } | undefined;
  if (typeof full?.text === "string") head.push(`  full        ${full.text}`);
  return `${[...head, ...(lines.length ? ["---", ...lines] : [])].join("\n")}\n`;
}
