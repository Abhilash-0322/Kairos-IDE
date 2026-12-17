// KAI-227: `kairos orchestrator`: the QChat Orchestrators, one per project plus the All Orchestrator
// over them. `list` and `show` read; `message` starts a turn in one, as QChat's composer does.
//
// The All Orchestrator's turns reach the others with this command (kairosd names the turn's chat in
// KAIROS_QCHAT_CONVERSATION). Messages go one way, from All to a project: a project's Orchestrator
// answers in its own chat and kairosd carries the reply back, so two Orchestrators cannot keep each
// other running. An agent's tool shell (KAIROS_REPORT_TOKEN set) cannot message one: the chat would
// show its words as the user's. Both guard against accidents; neither is a security boundary.
import { joinDisplayParts } from "@kairos/domain/format-status";
import { APP_PROJECT_ID } from "@kairos/domain/project-rules";
import { uuidv7 } from "@kairos/storage";
import { type Parsed, UsageError } from "./args.js";
import type { Connection } from "./connect.js";
import type { Endpoint } from "./endpoint.js";
import { EXIT, type ExitCode, KspRequestError } from "./errors.js";
import type { Io } from "./render.js";

export const ORCHESTRATOR_USAGE = `  kairos orchestrator list [--json]      each project's QChat Orchestrator: working or idle, and what needs you
  kairos orchestrator show <project> [--messages N] [--json]
                      its newest messages (default 6); <project> is a name, task prefix, or id,
                      and All is the Orchestrator over every project
  kairos orchestrator message <project> "<text>" [--wait <seconds>]
                      ask it something: it starts a turn in that project's chat. --wait (up to 600)
                      also waits for it to be free, then for its reply, and prints the reply`;

type Row = Record<string, unknown>;
const ALL_KEY = "tab:orchestrator";
const POLL_MS = 8_000;
const SHOWN_CHARS = 4_000;

export interface OrchestratorDeps {
  parse(argv: string[], extra: { value?: readonly string[]; boolean?: readonly string[] }): Parsed;
  endpointOf(args: Parsed): Endpoint;
  query<T>(endpoint: Endpoint, io: Io, work: (c: Connection) => Promise<T>): Promise<T | ExitCode>;
  env: NodeJS.ProcessEnv;
  now?: (() => number) | undefined;
  sleep(ms: number): Promise<void>;
}

/** The All Orchestrator's turn says so: what it reads here is not posted in its chat again. */
const senderOf = (deps: OrchestratorDeps): { sender?: string } => (deps.env["KAIROS_QCHAT_CHILD"] === "1" && deps.env["KAIROS_QCHAT_CONVERSATION"] === ALL_KEY ? { sender: "all_orchestrator" } : {});
const isAll = (project: Row): boolean => project["project_id"] === APP_PROJECT_ID;
const keyOf = (project: Row): string => (isAll(project) ? ALL_KEY : `project:${String(project["project_id"])}`);
const label = (project: Row): string => `${String(project["name"])}${project["task_prefix"] ? ` [${String(project["task_prefix"])}]` : ""}`;
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

async function projects(connection: Connection): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | null = null;
  do {
    const page = await connection.call("project.list", { limit: 500, cursor });
    rows.push(...(page["projects"] as Row[]));
    cursor = (page["next_cursor"] as string | null | undefined) ?? null;
  } while (cursor !== null);
  return rows;
}

/** A project by id, name, or task prefix, ignoring case; a name two projects share must be an id. */
export function pickProject(rows: readonly Row[], value: string): Row {
  const asked = value.trim().toLowerCase();
  const by = (field: string): Row[] => rows.filter((p) => typeof p[field] === "string" && (p[field] as string).toLowerCase() === asked);
  for (const field of ["project_id", "task_prefix", "name"]) {
    const found = by(field);
    if (found.length === 1) return found[0]!;
    if (found.length > 1) throw new UsageError(`${found.length} projects are named ${JSON.stringify(value)}; use a project_id: ${found.map((p) => String(p["project_id"])).join(", ")}`);
  }
  throw new UsageError(`no project ${JSON.stringify(value)}; use one of: ${rows.map(label).join(", ")}`);
}

const who = (m: Row): string => {
  const from = m["from"] as Row | undefined;
  if (from !== undefined) return `${String(from["name"])} Orchestrator`;
  return m["role"] === "user" ? "user" : m["role"] === "watch" ? "Kairos watch" : "orchestrator";
};

/** One message as text: who and when, the text, and its Needs-you lines. */
export function messageLines(m: Row): string[] {
  const needs = (m["needs_you"] ?? []) as Row[];
  return [
    joinDisplayParts([who(m), String(m["at"]), ...(m["failed"] === true ? ["failed"] : [])]),
    ...clip(String(m["text"]), SHOWN_CHARS).split("\n").map((l) => `  ${l}`),
    ...needs.map((n) => `  needs you: ${joinDisplayParts([...(n["task_key"] ? [String(n["task_key"])] : []), String(n["reason"]), String(n["text"])])}`),
  ];
}

export function listLines(rows: readonly { project: Row; state: Row | undefined; total: number }[]): string[] {
  return rows.map(({ project, state, total }) => joinDisplayParts([
    label(project), String(project["project_id"]), state?.["responding"] === true ? "working" : state?.["last_activity_at"] ? `idle since ${String(state["last_activity_at"])}` : "no messages yet",
    ...(total > 0 ? [`${total} need you`] : []),
  ]));
}

async function list(argv: string[], io: Io, deps: OrchestratorDeps): Promise<ExitCode> {
  const args = deps.parse(argv, {});
  if (args.positionals.length > 0 || args.rest.length > 0) throw new UsageError("orchestrator list takes no arguments");
  const got = await deps.query(deps.endpointOf(args), io, async (c) => {
    const all = await projects(c);
    const state = await c.call("qchat.get", { conversation: ALL_KEY, summary: true });
    const block = (state["orchestrator"] ?? {}) as Row;
    const byId = new Map(((block["projects"] ?? []) as Row[]).map((p) => [p["project_id"], p]));
    const tab = ((state["tabs"] ?? []) as Row[]).find((t) => t["tab_id"] === "orchestrator");
    return all.map((project) => {
      const row = isAll(project) ? tab : byId.get(project["project_id"]);
      return { project, state: row, total: Number((isAll(project) ? block : row)?.["escalation_count"] ?? 0) };
    });
  });
  if (typeof got === "number") return got;
  io.out(args.has("json")
    ? `${JSON.stringify({ orchestrators: got.map(({ project, state, total }) => ({ project_id: project["project_id"], name: project["name"], task_prefix: project["task_prefix"] ?? null, conversation: keyOf(project), responding: state?.["responding"] === true, last_activity_at: state?.["last_activity_at"] ?? null, escalation_count: total })) })}\n`
    : `${listLines(got).join("\n")}\n`);
  return EXIT.ok;
}

async function show(argv: string[], io: Io, deps: OrchestratorDeps): Promise<ExitCode> {
  const args = deps.parse(argv, { value: ["messages"] });
  const [name, ...extra] = args.positionals;
  if (name === undefined || extra.length > 0 || args.rest.length > 0) throw new UsageError("orchestrator show needs one project; quote a name with spaces");
  const count = whole(args, "messages", 6, 1, 100);
  const got = await deps.query(deps.endpointOf(args), io, async (c) => {
    const project = pickProject(await projects(c), name);
    return { project, state: await c.call("qchat.get", { conversation: keyOf(project), ...senderOf(deps) }) };
  });
  if (typeof got === "number") return got;
  const chat = got.state["conversation"] as Row;
  const messages = (chat["messages"] as Row[]).slice(-count);
  if (args.has("json")) {
    io.out(`${JSON.stringify({ project_id: got.project["project_id"], name: got.project["name"], conversation: chat["conversation"], responding: chat["responding"], total: chat["total"], messages })}\n`);
    return EXIT.ok;
  }
  io.out([joinDisplayParts([`${label(got.project)} Orchestrator`, chat["responding"] === true ? "working" : "idle", `${String(chat["total"])} messages`]), ...messages.flatMap(messageLines)].join("\n") + "\n");
  return EXIT.ok;
}

function whole(args: Parsed, name: string, fallback: number, low: number, high: number): number {
  const raw = args.value(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < low || value > high) throw new UsageError(`--${name} must be a whole number from ${low} to ${high}`);
  return value;
}

/** Long-polls the chat until `done` holds or the deadline passes; the last state read. */
async function pollUntil(c: Connection, deps: OrchestratorDeps, conversation: string, first: Row | null, deadline: number, done: (state: Row) => boolean): Promise<Row> {
  const now = deps.now ?? Date.now;
  let state = first ?? await c.call("qchat.get", { conversation, ...senderOf(deps) });
  while (!done(state)) {
    const left = deadline - now();
    if (left <= 0) return state;
    const revision = state["revision"];
    const started = now();
    state = await c.call("qchat.get", { conversation, revision, wait_ms: Math.min(POLL_MS, left), ...senderOf(deps) }, POLL_MS + 10_000);
    // An unchanged answer that did not wait (kairosd is stopping): do not spin.
    if (state["revision"] === revision && now() - started < 500) await deps.sleep(Math.min(1_000, left));
  }
  return state;
}

const responding = (state: Row): boolean => (state["conversation"] as Row)["responding"] === true;

async function message(argv: string[], io: Io, deps: OrchestratorDeps): Promise<ExitCode> {
  const args = deps.parse(argv, { value: ["wait", "command-id"] });
  const [name, ...words] = args.positionals;
  const text = [...words, ...args.rest].join(" ").trim();
  if (name === undefined || text === "") throw new UsageError('orchestrator message needs a project and the text in quotes, as in: kairos orchestrator message KAI "What is blocked?"');
  const wait = whole(args, "wait", 0, 0, 600);
  if (deps.env["KAIROS_REPORT_TOKEN"]) throw new UsageError("an agent cannot message an Orchestrator as the user; reach the user with kairos notify");
  // A QChat turn: only All's may message, and only a project's Orchestrator.
  const turn = deps.env["KAIROS_QCHAT_CHILD"] === "1";
  if (turn && deps.env["KAIROS_QCHAT_CONVERSATION"] !== ALL_KEY) throw new UsageError("only the All Orchestrator messages other Orchestrators; tell the user which project's Orchestrator to open");
  const now = deps.now ?? Date.now;
  const deadline = now() + wait * 1_000;
  const got = await deps.query(deps.endpointOf(args), io, async (c) => {
    const project = pickProject(await projects(c), name);
    const conversation = keyOf(project);
    if (turn && isAll(project)) throw new UsageError("this is the All Orchestrator's own chat; name a project");
    if (wait > 0) {
      const free = await pollUntil(c, deps, conversation, null, deadline, (s) => !responding(s));
      if (responding(free)) return { project, sent: false, reply: null, running: true };
    }
    let state: Row;
    try {
      state = await c.call("qchat.send", { command_id: args.value("command-id") ?? uuidv7(now()), conversation, text, ...senderOf(deps) });
    } catch (error) {
      if (error instanceof KspRequestError && error.error.code === "E_BUSY") return { project, sent: false, reply: null, running: true };
      throw error;
    }
    const mine = ((state["conversation"] as Row)["messages"] as Row[]).findLast((m) => m["role"] === "user")?.["message_id"];
    if (wait > 0) state = await pollUntil(c, deps, conversation, state, deadline, (s) => !responding(s));
    const all = (state["conversation"] as Row)["messages"] as Row[];
    const at = all.findIndex((m) => m["message_id"] === mine);
    const reply = at < 0 ? undefined : all.slice(at + 1).find((m) => m["role"] === "agent");
    return { project, sent: true, reply: reply ?? null, running: responding(state) };
  });
  if (typeof got === "number") return got;
  const { project, sent, reply, running } = got;
  if (args.has("json")) io.out(`${JSON.stringify({ project_id: project["project_id"], name: project["name"], sent, running, reply })}\n`);
  else if (!sent) io.err(`The ${label(project)} Orchestrator is answering another message; nothing was sent. Try again later${wait > 0 ? "" : ", or add --wait <seconds>"}.\n`);
  else if (reply !== null) io.out(`${messageLines(reply).join("\n")}\n`);
  else if (!running) io.out(`The ${label(project)} Orchestrator's turn ended without a reply (stopped, or its chat was cleared).\n`);
  else io.out(`Sent. The ${label(project)} Orchestrator is working on it. ${turn ? "If this turn does not read its reply, the reply is posted in this chat." : `Read its reply with kairos orchestrator show ${JSON.stringify(String(project["name"]))}.`}\n`);
  return sent ? EXIT.ok : EXIT.refused;
}

export async function orchestrator(verb: string | undefined, argv: string[], io: Io, deps: OrchestratorDeps): Promise<ExitCode> {
  if (verb === "list") return await list(argv, io, deps);
  if (verb === "show") return await show(argv, io, deps);
  if (verb === "message") return await message(argv, io, deps);
  throw new UsageError(`unknown orchestrator command ${verb ?? "(none)"}; use list, show, or message`);
}
