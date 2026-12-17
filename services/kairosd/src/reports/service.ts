// KAI-117 / M11 (docs/modules/m11-reports.md): the Reports group in kairosd. Mutations follow
// M4 section 7: replay first, then the state change and its receipt in one storage command
// (the handler module, @kairos/reports' module.ts, answers the wire form the receipt keeps).
// Generation runs in @kairos/reports' ReportEngine, off the control loop's critical path at P3
// priority; schedules use one timer for the earliest due run and catch a missed run up once.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DomainError } from "@kairos/domain";
import { inputHash, kspError, KSP_LIMITS, type Role } from "@kairos/ksp/ksp";
import {
  FileArtifactSink,
  ReportEngine,
  ReportInputError,
  isUuid,
  nextRunAt,
  parseGenerate,
  parseSchedule,
  runOf,
  scheduleOf,
  scheduledPeriod,
  sha256,
  type GenerateContext,
  type ReportDocument,
  type ReportRow,
  type ScheduleRow,
  type StartArgs,
} from "@kairos/reports";
import { STORAGE_CODES, UUID_V7, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { failWith, KspFailure } from "../ksp/handlers.js";

export interface ReportsStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  apply(name: string, args: unknown): Promise<unknown>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export interface ReportsServiceOptions {
  storage: ReportsStorage;
  /** The support directory; artifacts go to `<support>/reports`. */
  support: string;
  newId: () => string;
  kairosVersion: string | null;
  transcripts?: GenerateContext["transcripts"];
  /** `benchmarks/results` override; defaults to KAIROS_BENCHMARK_RESULTS, then this checkout's. */
  resultsRoot?: string | null;
  now?: () => number;
  trace?: (event: string, detail: Record<string, unknown>) => void;
  /** Test seam: replaces the generator. */
  generate?: (ctx: GenerateContext) => Promise<ReportDocument>;
  /** 0 disables the schedule timer (tests drive `runDue`). */
  timers?: boolean;
}

export interface ReportsService {
  generate(body: Record<string, unknown>, role: Role): Promise<object>;
  cancel(body: Record<string, unknown>, role: Role): Promise<object>;
  markRead(body: Record<string, unknown>, role: Role): Promise<object>;
  scheduleSet(body: Record<string, unknown>, role: Role): Promise<object>;
  scheduleDelete(body: Record<string, unknown>, role: Role): Promise<object>;
  list(body: Record<string, unknown>): Promise<object>;
  get(body: Record<string, unknown>): Promise<object>;
  schedules(): Promise<object>;
  /** Marks runs left `running` by an exit as interrupted, runs missed schedules once, arms the timer. */
  start(): Promise<void>;
  /** Starts every due schedule now (the timer calls this). */
  runDue(): Promise<number>;
  idle(): Promise<void>;
  close(): Promise<void>;
}

const invalid = (message: string): never => failWith(kspError("E_INVALID_ARGUMENT", message));

export function reportsFailure(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  if (error instanceof ReportInputError) return invalid(error.message);
  const e = error as { code?: string; message?: string; details?: Record<string, unknown>; name?: string };
  if (error instanceof DomainError || (e.name === "DomainError" && typeof e.code === "string")) return failWith(kspError(e.code as string, e.message ?? "refused", e.details));
  if (typeof e.code === "string" && e.code.startsWith("E_")) return failWith(kspError(e.code, e.message ?? "refused", e.details));
  const entry = e.code === undefined ? undefined : STORAGE_CODES[e.code as keyof typeof STORAGE_CODES];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused the report command", e.details));
  throw error;
}

/** This checkout's `benchmarks/results`, when kairosd runs from a Kairos source tree. */
function defaultResultsRoot(): string | null {
  const env = process.env["KAIROS_BENCHMARK_RESULTS"];
  if (env !== undefined && env !== "") return existsSync(env) ? env : null;
  const candidate = fileURLToPath(new URL("../../../../benchmarks/results/", import.meta.url));
  return existsSync(candidate) ? candidate : null;
}

type ReceiptRow = { command_type: string; input_hash: string; result_json: string; committed_at: number };

export function createReportsService(o: ReportsServiceOptions): ReportsService {
  const now = o.now ?? Date.now;
  const trace = o.trace ?? (() => {});
  const resultsRoot = o.resultsRoot === undefined ? defaultResultsRoot() : o.resultsRoot;
  const engine = new ReportEngine({
    storage: o.storage,
    sink: new FileArtifactSink(join(o.support, "reports")),
    resultsRoot: () => resultsRoot,
    kairosCommit: o.kairosVersion,
    transcripts: o.transcripts ?? null,
    now,
    trace,
    ...(o.generate === undefined ? {} : { generate: o.generate }),
  });
  let timer: NodeJS.Timeout | null = null;
  let closed = false;

  const locks = new Map<string, Promise<void>>();
  async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    locks.set(key, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (locks.get(key) === next) locks.delete(key);
    }
  }
  const receiptRow = (id: string) => o.storage.query<ReceiptRow | null>("reports.receipt", { command_id: id });
  function answer(row: ReceiptRow, meta: CommandMeta, replayed: boolean): Record<string, unknown> {
    if (row.command_type !== meta.command_type || row.input_hash !== meta.input_hash) {
      return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
    }
    return {
      ...(JSON.parse(row.result_json) as Record<string, unknown>),
      receipt: { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed },
    };
  }

  /**
   * M4 section 7 for one report Mutation: `fields` are the request fields the input hash covers;
   * `prepare` validates and returns the handler name and args; `after` runs once, only for a
   * first (not replayed) commit.
   */
  async function receipted(
    type: string,
    raw: Record<string, unknown>,
    fields: readonly string[],
    role: Role,
    prepare: () => { name: string; args: unknown },
    after?: (result: Record<string, unknown>) => Promise<void> | void,
  ): Promise<object> {
    const commandId = raw["command_id"];
    if (typeof commandId !== "string" || !UUID_V7.test(commandId)) return invalid("command_id must be a lowercase UUIDv7");
    const body = Object.fromEntries(fields.filter((f) => raw[f] !== undefined).map((f) => [f, raw[f]]));
    const meta: CommandMeta = { command_id: commandId, command_type: type, input_hash: inputHash(body), client_role: role };
    return withLock(commandId, async () => {
      try {
        const prior = await receiptRow(commandId);
        if (prior !== null) return answer(prior, meta, true);
        const minted = Number.parseInt(commandId.slice(0, 8) + commandId.slice(9, 13), 16);
        const at = now();
        if (minted > at + 24 * 3_600_000) return invalid("command_id is more than 24 hours in the future");
        if (at - minted > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt"));
        const { name, args } = prepare();
        let outcome: CommandOutcome;
        try {
          outcome = await o.storage.command(name, args, meta);
        } catch (error) {
          if ((error as { code?: string }).code !== "S_CONFLICT") throw error;
          const committed = await receiptRow(commandId);
          if (committed !== null) return answer(committed, meta, true);
          throw error;
        }
        if (!("result" in outcome)) throw new Error(`${type} must commit an ordinary receipt`);
        const row = await receiptRow(commandId);
        if (row === null) throw new Error(`${type} committed without its receipt`);
        const result = answer(row, meta, outcome.replayed);
        if (!outcome.replayed && after !== undefined) await after(result);
        return result;
      } catch (error) {
        return reportsFailure(error);
      }
    });
  }

  const runId = (raw: Record<string, unknown>): string => (isUuid(raw["report_id"]) ? (raw["report_id"] as string) : invalid("report_id must be a lowercase UUID"));

  async function submit(id: string): Promise<void> {
    const row = await o.storage.query<ReportRow | null>("reports.get", { id });
    if (row !== null && row.phase === "running") engine.submit(row);
  }

  async function arm(): Promise<void> {
    if (closed || o.timers === false) return;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const { next_run_at } = await o.storage.query<{ next_run_at: number | null }>("reports.next_due");
    if (next_run_at === null || closed) return;
    const delay = Math.min(Math.max(next_run_at - now(), 0), 2 ** 31 - 1);
    timer = setTimeout(() => {
      timer = null;
      void runDue()
        .catch((e: unknown) => trace("report.schedule_failed", { message: String((e as Error)?.message ?? e).slice(0, 300) }))
        .finally(() => void arm().catch(() => undefined));
    }, delay);
    timer.unref();
  }

  async function runDue(): Promise<number> {
    const at = now();
    const due = await o.storage.query<ScheduleRow[]>("reports.due", { now: at });
    let started = 0;
    for (const s of due) {
      // One run per due schedule, however many times it was missed (M11 section 5).
      const period = scheduledPeriod(s.cadence, s.next_run_at);
      const args: StartArgs = {
        id: o.newId(),
        kind: s.kind,
        scope_type: s.scope_type,
        scope_id: s.scope_id,
        period_from: period.from,
        period_to: period.to,
        params_json: s.params_json,
        trigger: "scheduled",
        schedule_id: s.id,
        message: "queued",
        next_run_at: nextRunAt(s, at),
      };
      try {
        const out = (await o.storage.apply("reports.start", args)) as { result: { report: { id: string }; existing: boolean } };
        if (!out.result.existing) {
          await submit(out.result.report.id);
          started += 1;
        }
        trace("report.scheduled", { schedule_id: s.id, report_id: out.result.report.id, existing: out.result.existing });
      } catch (e) {
        trace("report.schedule_failed", { schedule_id: s.id, message: String((e as Error)?.message ?? e).slice(0, 300) });
      }
    }
    return started;
  }

  return {
    generate(raw, role) {
      return receipted("report.generate", raw, ["kind", "scope", "period", "params"], role, () => {
        const input = parseGenerate(raw, now());
        const args: StartArgs = {
          id: o.newId(),
          kind: input.kind,
          scope_type: input.scope.type,
          scope_id: input.scope.id,
          period_from: input.period.from,
          period_to: input.period.to,
          params_json: JSON.stringify(input.params),
          trigger: "on_demand",
          schedule_id: null,
          message: "queued",
        };
        return { name: "reports.start", args };
      }, async (result) => {
        if (result["existing"] !== true) await submit((result["report"] as { id: string }).id);
      });
    },
    cancel(raw, role) {
      return receipted("report.cancel", raw, ["report_id"], role, () => ({ name: "reports.cancel", args: { id: runId(raw) } }), (result) => {
        if (result["cancelled"] === true) engine.cancel((result["report"] as { id: string }).id);
      });
    },
    markRead(raw, role) {
      return receipted("report.mark_read", raw, ["report_id"], role, () => ({ name: "reports.mark_read", args: { id: runId(raw) } }));
    },
    scheduleSet(raw, role) {
      return receipted("report.schedule_set", raw, ["schedule"], role, () => {
        const s = parseSchedule(raw["schedule"]);
        // Outline 2.3 preservation: on an update, an omitted optional field keeps its stored value.
        const given = raw["schedule"] as Record<string, unknown>;
        const keep = (["scope", "params", "enabled"] as const).filter((field) => given[field] === undefined);
        return {
          name: "reports.schedule_set",
          args: {
            id: s.id ?? o.newId(),
            kind: s.kind,
            scope_type: s.scope.type,
            scope_id: s.scope.id,
            params_json: JSON.stringify(s.params),
            cadence: s.cadence,
            at_minute: s.at_minute,
            weekday: s.weekday,
            enabled: s.enabled,
            next_run_at: nextRunAt(s, now()),
            ...(s.id === null ? {} : { keep }),
          },
        };
      }, () => arm());
    },
    scheduleDelete(raw, role) {
      return receipted("report.schedule_delete", raw, ["schedule_id"], role, () => {
        if (!isUuid(raw["schedule_id"])) invalid("schedule_id must be a lowercase UUID");
        return { name: "reports.schedule_delete", args: { id: raw["schedule_id"] } };
      }, () => arm());
    },
    async list(raw) {
      try {
        const kind = raw["kind"] === undefined ? null : raw["kind"];
        if (kind !== null && !["token_usage", "performance", "user", "latency"].includes(kind as string)) invalid("kind is not a report kind");
        const limit = raw["limit"] === undefined ? 50 : raw["limit"];
        if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 500) invalid("limit must be 1 to 500");
        const out = await o.storage.query<{ rows: ReportRow[]; unread: number }>("reports.list", { kind, unread_only: raw["unread_only"] === true, limit });
        return { reports: out.rows.map(runOf), unread: out.unread };
      } catch (error) {
        return reportsFailure(error);
      }
    },
    async get(raw) {
      try {
        const row = await o.storage.query<ReportRow | null>("reports.get", { id: runId(raw) });
        if (row === null) return failWith(kspError("E_NOT_FOUND", "no report with that report_id"));
        const report = runOf(row);
        if (raw["content"] !== true || row.phase !== "completed" || row.artifact_path === null) return { report };
        // Content is served only when the files still match the hashes the run recorded.
        try {
          const markdown = readFileSync(row.artifact_path, "utf8");
          const json = readFileSync(row.artifact_path.replace(/\.md$/, ".json"), "utf8");
          if (sha256(markdown) !== row.artifact_sha256 || (row.data_sha256 !== null && sha256(json) !== row.data_sha256)) {
            trace("report.artifact_mismatch", { report_id: row.id });
            return failWith(kspError("E_STORAGE", "the report's artifact no longer matches its recorded hash", { report_id: row.id }));
          }
          return { report, markdown, data: JSON.parse(json) as object };
        } catch (error) {
          if (error instanceof KspFailure) throw error;
          return failWith(kspError("E_NOT_FOUND", "the report's artifact is missing", { report_id: row.id }));
        }
      } catch (error) {
        return reportsFailure(error);
      }
    },
    async schedules() {
      try {
        return { schedules: (await o.storage.query<ScheduleRow[]>("reports.schedules")).map(scheduleOf) };
      } catch (error) {
        return reportsFailure(error);
      }
    },
    async start() {
      const interrupted = await o.storage.apply("reports.interrupt_all", { message: "coordinator restarted" });
      trace("reports.started", { interrupted: (interrupted as { result: number }).result, results_root: resultsRoot !== null });
      await runDue();
      await arm();
    },
    runDue,
    idle: () => engine.idle(),
    async close() {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      await engine.close();
    },
  };
}
