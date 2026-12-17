// KAI-128 lane 4: the state behind the Schedule page, its entry points, and the phone's Schedule
// screen. One model per bridge lives as long as the app, as Focus Queue's QueueViewModel holds its
// scheduled launches, resumes, and run history (QueueViewModel.swift 1448-1630, 8750-8935). It
// reads schedule.list plus the report schedules and scheduled report runs once, then rereads only
// on kairosd's journal events (no polling, M16-C4):
//   schedule.updated                           -> schedules, runs, and heavy builds (KAI-246)
//   report.updated, report.schedule_updated    -> report schedules and runs
//   reload_required, or a new list load        -> everything
// Every call returns an Outcome; failures become state, never a throw. A kairosd older than
// KAI-128 answers E_UNKNOWN_TYPE for schedule.list: that is `unsupported`, not an error.
//
// It also holds whether the Schedule page is open, so every entry point (the rail's Schedule
// toggle, the header's "· N scheduled" link, the Process board's Schedule card, the palette)
// shows and flips the same state.
import type { KairosBridge, LoadMessage } from "../bridge.js";
import { eventMeaning } from "../load.js";
import { loadSchedules, type ReportRun, type ReportSchedule } from "../api/reports.js";
import { cancelSchedule, listSchedules, REPORT_RUNS_LIMIT, retimeReportSchedule, retimeSchedule, scheduleErrorText, UNSUPPORTED_CODES } from "../api/schedule.js";
import { scheduledActionCount, type Outcome, type Schedule, type ScheduleActions, type ScheduleData } from "./contract.js";

/** The first reads retry an E_NOT_READY kairosd after these delays (as reports-model.ts does). */
export const NOT_READY_RETRY_MS = [1_000, 2_000, 4_000] as const;

/** Scheduled report runs older than this leave the timeline, as Focus Queue's run history does. */
export const HISTORY_MS = 2 * 24 * 60 * 60 * 1000;

/** Report read failures that only mean "this connection cannot read reports" (the phone, the demo). */
const QUIET_REPORT_CODES: readonly string[] = ["E_DEMO", "E_ACCESS_LEVEL", "E_ROLE_FORBIDDEN", "E_IPC_DENIED", "E_UNKNOWN_TYPE"];

/** Each completed list load has a new loadId; events in the gap are gone, so the model rereads. */
export type LoadWatch = { subscribe(listener: (state: { loadId: string | null }) => void): () => void };

export type ScheduleDeps = { now?: () => Date; delay?: (ms: number) => Promise<void> };

export type ScheduleSnapshot = {
  data: ScheduleData;
  /** schedule.list matched more than LIST_PARAMS.limit schedules; the rest are not shown. */
  truncated: boolean;
  /** Pending launches plus pending or claimed resumes (contract.ts scheduledActionCount). */
  scheduledCount: number;
  /** The Schedule page is open over the workbench. */
  pageOpen: boolean;
};

const EMPTY_DATA: ScheduleData = { loaded: false, error: null, unsupported: false, schedules: [], runs: [], reportSchedules: [], reportRuns: [] };

/** One reread at a time; a request while one runs queues exactly one more. */
class Coalesced {
  private running = false;
  private dirty = false;
  private readonly work: () => Promise<void>;
  constructor(work: () => Promise<void>) { this.work = work; }
  /** A read is going (or queued); a first-read request would only repeat it. */
  get busy(): boolean { return this.running; }
  request(): void {
    if (this.running) { this.dirty = true; return; }
    this.running = true;
    void this.work().finally(() => {
      this.running = false;
      if (this.dirty) { this.dirty = false; this.request(); }
    });
  }
}

const models = new WeakMap<KairosBridge, ScheduleModel>();

/** The app's one Schedule model for this bridge. */
export function scheduleModelFor(bridge: KairosBridge): ScheduleModel {
  let model = models.get(bridge);
  if (model === undefined) {
    model = new ScheduleModel(bridge);
    models.set(bridge, model);
  }
  return model;
}

/** Scheduled report runs from the last 2 days, newest first. */
export function recentScheduledRuns(runs: readonly ReportRun[], nowMs: number): ReportRun[] {
  const since = nowMs - HISTORY_MS;
  const at = (run: ReportRun): number => Date.parse(run.finished_at ?? run.started_at) || 0;
  return runs.filter((run) => run.trigger === "scheduled" && at(run) >= since).sort((a, b) => at(b) - at(a));
}

export class ScheduleModel {
  private snapshot: ScheduleSnapshot = { data: EMPTY_DATA, truncated: false, scheduledCount: 0, pageOpen: false };
  private readonly listeners = new Set<() => void>();
  private off: (() => void) | null = null;
  private offLoads: (() => void) | null = null;
  private watched: LoadWatch | null = null;
  private lastLoadId: string | null = null;
  private disposed = false;
  private schedulesLoaded = false;
  private reportsLoaded = false;
  private reportError: string | null = null;
  private scheduleError: string | null = null;
  private readonly schedulesReread = new Coalesced(() => this.readSchedules());
  private readonly reportsReread = new Coalesced(() => this.readReports());

  private readonly bridge: KairosBridge;
  private readonly now: () => Date;
  private readonly delay: (ms: number) => Promise<void>;
  constructor(bridge: KairosBridge, deps: ScheduleDeps = {}) {
    this.bridge = bridge;
    this.now = deps.now ?? (() => new Date());
    this.delay = deps.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get current(): ScheduleSnapshot { return this.snapshot; }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): ScheduleSnapshot => this.snapshot;

  private emit(next: ScheduleSnapshot): void {
    if (this.disposed) return;
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  private patchData(next: Partial<ScheduleData>, truncated = this.snapshot.truncated): void {
    const data: ScheduleData = { ...this.snapshot.data, ...next };
    this.emit({ ...this.snapshot, data, truncated, scheduledCount: scheduledActionCount(data.schedules) });
  }

  /** The shown error: schedule.list's, else a report read's unless it only means "no access here". */
  private errorText(): string | null { return this.scheduleError ?? this.reportError; }

  // ---- Page visibility ----------------------------------------------------------------

  setPageOpen(open: boolean): void {
    if (this.snapshot.pageOpen === open) return;
    this.emit({ ...this.snapshot, pageOpen: open });
  }

  togglePage(): void { this.setPageOpen(!this.snapshot.pageOpen); }

  // ---- Life ---------------------------------------------------------------------------

  /**
   * Starts following kairosd (once, for the app's life) and reads whatever has not loaded.
   * `loads` is the app's ListModel: each new load (a reconnect) rereads everything.
   */
  attach(loads?: LoadWatch): void {
    this.disposed = false;
    if (this.off === null) this.off = this.bridge.ksp.onEvent((msg) => this.handleMessage(msg));
    if (loads !== undefined && loads !== this.watched) this.watch(loads);
    if (!this.schedulesLoaded && !this.schedulesReread.busy) this.schedulesReread.request();
    if (!this.reportsLoaded && !this.reportsReread.busy) this.reportsReread.request();
  }

  /** Stops listening for good (tests). */
  dispose(): void {
    this.disposed = true;
    this.off?.();
    this.off = null;
    this.offLoads?.();
    this.offLoads = null;
    this.watched = null;
  }

  private watch(loads: LoadWatch): void {
    this.offLoads?.();
    this.watched = loads;
    let first = true;
    this.offLoads = loads.subscribe((state) => {
      const next = state.loadId;
      if (first) { first = false; this.lastLoadId = next; return; }
      if (next === null || next === this.lastLoadId) return;
      this.lastLoadId = next;
      this.reload();
    });
  }

  handleMessage(msg: LoadMessage): void {
    if (this.disposed) return;
    if (msg.kind === "reload_required") { this.reload(); return; }
    if (msg.kind !== "event") return;
    const { type } = eventMeaning(msg);
    if (type === "schedule.updated") this.schedulesReread.request();
    else if (type === "report.updated" || type === "report.schedule_updated") this.reportsReread.request();
  }

  // ---- Reads --------------------------------------------------------------------------

  /** Retries an E_NOT_READY kairosd at 1, 2, then 4 s, until the part has loaded once. */
  private async firstRead<T>(read: () => Promise<Outcome<T>>, loaded: () => boolean): Promise<Outcome<T>> {
    let out = await read();
    for (const ms of NOT_READY_RETRY_MS) {
      if (out.ok || out.code !== "E_NOT_READY" || loaded() || this.disposed) return out;
      await this.delay(ms);
      out = await read();
    }
    return out;
  }

  private async readSchedules(): Promise<void> {
    const out = await this.firstRead(() => listSchedules(this.bridge), () => this.schedulesLoaded);
    if (out.ok) {
      this.schedulesLoaded = true;
      this.scheduleError = null;
      this.patchData({ loaded: true, unsupported: false, schedules: out.value.schedules, runs: out.value.runs, builds: out.value.builds, error: this.errorText() }, out.value.truncated);
      return;
    }
    if (UNSUPPORTED_CODES.includes(out.code)) {
      // An older kairosd: the page says so and still shows the report schedules.
      this.schedulesLoaded = true;
      this.scheduleError = null;
      this.patchData({ loaded: true, unsupported: true, schedules: [], runs: [], builds: [], error: this.errorText() }, false);
      return;
    }
    this.scheduleError = out.error;
    this.patchData({ loaded: true, error: this.errorText() });
  }

  private async readReports(): Promise<void> {
    const [schedules, runs] = await Promise.all([
      this.firstRead(() => loadSchedules(this.bridge), () => this.reportsLoaded),
      this.firstRead(() => listReportRuns(this.bridge), () => this.reportsLoaded),
    ]);
    const failed = !schedules.ok ? schedules : !runs.ok ? runs : null;
    this.reportError = failed === null || QUIET_REPORT_CODES.includes(failed.code) ? null : failed.error;
    if (failed === null) this.reportsLoaded = true;
    const next: Partial<ScheduleData> = { error: this.errorText() };
    if (schedules.ok) next.reportSchedules = schedules.value;
    if (runs.ok) next.reportRuns = recentScheduledRuns(runs.value, this.now().getTime());
    this.patchData(next);
  }

  /** Rereads everything (the page's Reload, reload_required, a new list load). */
  reload(): void {
    this.schedulesReread.request();
    this.reportsReread.request();
  }

  // ---- Actions ------------------------------------------------------------------------

  private replaceSchedule(saved: Schedule): void {
    const schedules = this.snapshot.data.schedules;
    this.patchData({ schedules: schedules.some((s) => s.id === saved.id) ? schedules.map((s) => (s.id === saved.id ? saved : s)) : [...schedules, saved] });
  }

  async retime(scheduleId: string, fireAtMs: number): Promise<Outcome<Schedule>> {
    const out = await retimeSchedule(this.bridge, scheduleId, fireAtMs);
    if (out.ok) this.replaceSchedule(out.value);
    return out;
  }

  async cancel(scheduleId: string): Promise<Outcome<Schedule>> {
    const out = await cancelSchedule(this.bridge, scheduleId);
    // Cancelling removes a pending schedule (schedules.schema.json schedule.cancel.response).
    if (out.ok) this.patchData({ schedules: this.snapshot.data.schedules.filter((s) => s.id !== scheduleId) });
    return out;
  }

  async retimeReport(reportScheduleId: string, atMinute: number, weekday: number | null): Promise<Outcome<ReportSchedule>> {
    const existing = this.snapshot.data.reportSchedules.find((s) => s.id === reportScheduleId);
    if (existing === undefined) return { ok: false, error: "That report schedule is gone; reload the schedule.", code: "E_NOT_FOUND" };
    const out = await retimeReportSchedule(this.bridge, existing, atMinute, weekday);
    if (out.ok) this.patchData({ reportSchedules: this.snapshot.data.reportSchedules.map((s) => (s.id === out.value.id ? out.value : s)) });
    return out;
  }

  /** The page's ScheduleActions, bound to this model (stable for the model's life). */
  readonly actions: ScheduleActions = {
    reload: () => this.reload(),
    retime: (id, ms) => this.retime(id, ms),
    cancel: (id) => this.cancel(id),
    retimeReport: (id, atMinute, weekday) => this.retimeReport(id, atMinute, weekday),
  };
}

/**
 * report.list's newest runs, enough to cover 2 days of scheduled reports (4 kinds, daily). The
 * list has no trigger filter, so on-demand runs share the limit; REPORT_RUNS_LIMIT keeps the frame
 * far under the relay's 256 KiB cap (a ReportRun is under 1 KB).
 */
async function listReportRuns(bridge: KairosBridge): Promise<Outcome<ReportRun[]>> {
  try {
    const out = await bridge.ksp.call("report.list", { limit: REPORT_RUNS_LIMIT });
    return { ok: true, value: (out["reports"] ?? []) as ReportRun[] };
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
    return { ok: false, error: scheduleErrorText(error), code };
  }
}
