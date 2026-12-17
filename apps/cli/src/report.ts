// KAI-117: `kairos report ...` over the Reports group (M11 section 8). generate, cancel, read
// (mark_read), and schedule set/delete are journaled Mutations with receipts, so a lost answer is
// retried with the same command_id; list, show, and schedule list are queries. `generate --wait`
// polls report.get until the run finishes, then prints its Markdown.
import { UsageError } from "./args.js";
import { EXIT, type ExitCode } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { runMutation } from "./runner.js";
import type { WorkspaceDeps } from "./workspace.js";

export const REPORT_USAGE = `  kairos report generate <token_usage|performance|user|latency> [--task <task_id> | --project <project_id>]
                       [--from <time>] [--to <time>] [--x-tokens <n>] [--wait]
  kairos report list [--kind <kind>] [--unread] [--limit <n>]
  kairos report show <report_id> [--json]
  kairos report cancel <report_id>
  kairos report read <report_id>            mark a completed report read
  kairos report schedule set <kind> (--daily HH:MM | --weekly <0-6> HH:MM) [--task <id> | --project <id>]
                       [--id <schedule_id>] [--disabled]
  kairos report schedule delete <schedule_id>
  kairos report schedule list`;

const KINDS = ["token_usage", "performance", "user", "latency"];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Run = { id: string; kind: string; phase: string; message: string; unread: boolean; started_at: string; finished_at: string | null; trigger: string; error: string | null; artifact: { path: string } | null };

/** A run in a few lines (`--json` prints the whole result). */
export function reportLines(b: Record<string, unknown>): string[] {
  const r = b["report"] as Run | undefined;
  const s = b["schedule"] as { id: string; kind: string; cadence: string; at_minute: number; weekday: number | null; next_run_at: string } | undefined;
  if (s !== undefined) return [`schedule    ${s.id}`, `kind        ${s.kind}`, `cadence     ${s.cadence}${s.weekday === null ? "" : ` (weekday ${s.weekday})`} at ${hhmm(s.at_minute)}`, `next run    ${s.next_run_at}`];
  if (r === undefined) return [];
  return [`report      ${r.id}`, `kind        ${r.kind}`, `phase       ${r.phase}${r.message ? ` (${r.message})` : ""}`, ...(b["existing"] === true ? ["note        a run of this kind and scope was already running"] : []), ...(r.artifact ? [`artifact    ${r.artifact.path}`] : [])];
}

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

function minuteOf(text: string | undefined): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text ?? "");
  if (m === null || Number(m[1]) > 23 || Number(m[2]) > 59) throw new UsageError("a time must be HH:MM (24-hour, local)");
  return Number(m[1]) * 60 + Number(m[2]);
}

function scopeOf(task: string | undefined, project: string | undefined): Record<string, unknown> | undefined {
  if (task !== undefined && project !== undefined) throw new UsageError("choose --task or --project, not both");
  if (task !== undefined) return { type: "task", id: task };
  if (project !== undefined) return { type: "project", id: project };
  return undefined;
}

export async function reportCommand(verb: string | undefined, argv: string[], io: Io, deps: WorkspaceDeps): Promise<ExitCode> {
  const args = deps.parse(argv, {
    value: [...deps.mutationFlags, "task", "project", "from", "to", "x-tokens", "kind", "limit", "daily", "weekly", "id"],
    boolean: ["wait", "unread", "disabled"],
  });
  if (args.rest.length) throw new UsageError("report does not take a child command after --");
  const endpoint = deps.endpointOf(args);
  const [first, ...more] = args.positionals;
  const needId = (what: string): string => {
    if (first === undefined || more.length > 0) throw new UsageError(`report ${what} takes one report_id\n${REPORT_USAGE}`);
    return first;
  };
  switch (verb) {
    case "generate": {
      if (first === undefined || !KINDS.includes(first) || more.length > 0) throw new UsageError(`report generate takes one kind: ${KINDS.join(", ")}`);
      const scope = scopeOf(args.value("task"), args.value("project"));
      const from = args.value("from");
      const to = args.value("to");
      const x = args.value("x-tokens");
      if (x !== undefined && !/^\d+$/.test(x)) throw new UsageError("--x-tokens takes a whole number");
      const body: Record<string, unknown> = {
        kind: first,
        ...(scope === undefined ? {} : { scope }),
        ...(from === undefined ? {} : { period: { from, ...(to === undefined ? {} : { to }) } }),
        ...(x === undefined ? {} : { params: { x_tokens: Number(x) } }),
      };
      if (from === undefined && to !== undefined) throw new UsageError("--to needs --from");
      const result = await runMutation("report.generate", body, deps.runOptions(args, endpoint));
      if (!args.has("wait") || result.status !== "done" || !result.response?.ok) return printResult(io, result, args.has("json"), reportLines);
      const id = ((result.response.body as Record<string, unknown>)["report"] as Run).id;
      for (;;) {
        const got = await deps.query(endpoint, io, (c) => c.call("report.get", { report_id: id, content: true }));
        if (typeof got === "number") return got;
        const run = got["report"] as Run;
        if (run.phase === "running") {
          await sleep(250);
          continue;
        }
        if (args.has("json")) io.out(`${JSON.stringify(got)}\n`);
        else if (run.phase === "completed") io.out(String(got["markdown"] ?? ""));
        else io.err(`report ${run.id} ${run.phase}${run.message ? `: ${run.message}` : ""}${run.error ? `\n${run.error}` : ""}\n`);
        return run.phase === "completed" ? EXIT.ok : EXIT.refused;
      }
    }
    case "list": {
      if (first !== undefined) throw new UsageError("report list takes no positional arguments");
      const kind = args.value("kind");
      if (kind !== undefined && !KINDS.includes(kind)) throw new UsageError(`--kind must be one of ${KINDS.join(", ")}`);
      const limit = args.value("limit");
      const got = await deps.query(endpoint, io, (c) => c.call("report.list", { ...(kind === undefined ? {} : { kind }), ...(args.has("unread") ? { unread_only: true } : {}), ...(limit === undefined ? {} : { limit: Number(limit) }) }));
      if (typeof got === "number") return got;
      if (args.has("json")) {
        io.out(`${JSON.stringify(got)}\n`);
        return EXIT.ok;
      }
      const runs = got["reports"] as Run[];
      io.out([`${String(got["unread"])} unread`, ...runs.map((r) => `${r.unread ? "*" : " "} ${r.id}  ${r.kind.padEnd(11)} ${r.phase.padEnd(11)} ${r.trigger.padEnd(9)} ${r.started_at}`)].join("\n") + "\n");
      return EXIT.ok;
    }
    case "show": {
      const id = needId("show");
      const got = await deps.query(endpoint, io, (c) => c.call("report.get", { report_id: id, content: true }));
      if (typeof got === "number") return got;
      if (args.has("json")) io.out(`${JSON.stringify(got)}\n`);
      else if (typeof got["markdown"] === "string") io.out(got["markdown"]);
      else io.out(reportLines(got).join("\n") + "\n");
      return EXIT.ok;
    }
    case "cancel":
      return printResult(io, await runMutation("report.cancel", { report_id: needId("cancel") }, deps.runOptions(args, endpoint)), args.has("json"), reportLines);
    case "read":
      return printResult(io, await runMutation("report.mark_read", { report_id: needId("read") }, deps.runOptions(args, endpoint)), args.has("json"), reportLines);
    case "schedule": {
      const [action, ...words] = args.positionals;
      if (action === "list") {
        const got = await deps.query(endpoint, io, (c) => c.call("report.schedules", {}));
        if (typeof got === "number") return got;
        if (args.has("json")) io.out(`${JSON.stringify(got)}\n`);
        else {
          const list = got["schedules"] as { id: string; kind: string; cadence: string; at_minute: number; weekday: number | null; enabled: boolean; next_run_at: string }[];
          io.out((list.length === 0 ? ["no schedules"] : list.map((s) => `${s.id}  ${s.kind.padEnd(11)} ${s.cadence}${s.weekday === null ? "" : `/${s.weekday}`} ${hhmm(s.at_minute)}  ${s.enabled ? "on " : "off"}  next ${s.next_run_at}`)).join("\n") + "\n");
        }
        return EXIT.ok;
      }
      if (action === "delete") {
        if (words.length !== 1) throw new UsageError("report schedule delete takes one schedule_id");
        return printResult(io, await runMutation("report.schedule_delete", { schedule_id: words[0] }, deps.runOptions(args, endpoint)), args.has("json"), () => []);
      }
      if (action === "set") {
        const kind = words[0];
        if (kind === undefined || !KINDS.includes(kind)) throw new UsageError(`report schedule set takes one kind: ${KINDS.join(", ")}`);
        const daily = args.value("daily");
        const weekly = args.value("weekly");
        if ((daily === undefined) === (weekly === undefined)) throw new UsageError("choose --daily HH:MM or --weekly <0-6> HH:MM");
        let cadence: Record<string, unknown>;
        if (daily !== undefined) {
          if (words.length !== 1) throw new UsageError("report schedule set <kind> --daily HH:MM");
          cadence = { cadence: "daily", at_minute: minuteOf(daily) };
        } else {
          if (words.length !== 2 || !/^[0-6]$/.test(weekly ?? "")) throw new UsageError("report schedule set <kind> --weekly <0-6> HH:MM (0 is Sunday)");
          cadence = { cadence: "weekly", weekday: Number(weekly), at_minute: minuteOf(words[1]) };
        }
        const scope = scopeOf(args.value("task"), args.value("project"));
        const id = args.value("id");
        const schedule = { kind, ...cadence, ...(scope === undefined ? {} : { scope }), ...(id === undefined ? {} : { id }), ...(args.has("disabled") ? { enabled: false } : {}) };
        return printResult(io, await runMutation("report.schedule_set", { schedule }, deps.runOptions(args, endpoint)), args.has("json"), reportLines);
      }
      throw new UsageError(`report schedule takes set, delete, or list\n${REPORT_USAGE}`);
    }
    default:
      throw new UsageError(`unknown report command ${verb ?? "(none)"}\n${REPORT_USAGE}`);
  }
}
