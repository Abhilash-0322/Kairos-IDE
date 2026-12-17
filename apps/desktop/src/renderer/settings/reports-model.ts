// KAI-127 lane 5: the state behind Settings › General › Reports. One model per bridge lives as
// long as the app, as Focus Queue's QueueViewModel does, so a run's outcome line survives leaving
// the tab or closing Settings. It reads schedules and the run list on the first mount, then
// follows kairosd's report.updated and report.schedule_updated events (M11 section 8) and the
// app's load changes, so an open Settings page sends no request while nothing changes (M16-C4).
// While no card is mounted it follows only the run it shows and rereads the rest on the next
// mount. Every call returns an Outcome; failures become inline text in the state, never a throw.
import type { KairosBridge, LoadMessage } from "../bridge.js";
import { eventMeaning } from "../load.js";
import {
  cancelReport, deleteSchedule, generateReport, getReport, listReports, loadSchedules, markReportRead, outcomeLine, tooLargeToShow, runningRun, setSchedule,
  type Cadence, type GenerateRequest, type Outcome, type ReportKind, type ReportRun, type ReportSchedule, type ScheduleChange,
} from "../api/reports.js";

/** A new schedule runs at 08:00 local time; a weekly one on Monday. */
export const DEFAULT_AT_MINUTE = 8 * 60;
export const DEFAULT_WEEKDAY = 1;

/** The first reads retry an E_NOT_READY kairosd after these delays, while a card is mounted. */
export const NOT_READY_RETRY_MS = [1_000, 2_000, 4_000] as const;

/**
 * The app's list model, as far as this needs it: each completed load (a reload or a reconnect)
 * has a new loadId. The new subscription starts at the head, so events in the gap are gone and
 * the card rereads (bridge/control.ts startLoad sends no reload_required for it).
 */
export type LoadWatch = { subscribe(listener: (state: { loadId: string | null }) => void): () => void };

export type ReportsDeps = { now?: () => Date; delay?: (ms: number) => Promise<void> };

const models = new WeakMap<KairosBridge, ReportsModel>();

/** The app's one Reports model for this bridge. */
export function reportsModelFor(bridge: KairosBridge): ReportsModel {
  let model = models.get(bridge);
  if (model === undefined) {
    model = new ReportsModel(bridge);
    models.set(bridge, model);
  }
  return model;
}

/** `tooLarge`: the report's content was not fetched, to keep the answer under the relay's frame cap. */
export type OpenedReport = { id: string; report: ReportRun | null; markdown: string | null; loading: boolean; error: string | null; tooLarge: boolean };

export type ReportsState = {
  /** null until report.schedules answers. */
  schedules: ReportSchedule[] | null;
  schedulesError: string | null;
  /** Kinds whose schedule write is in flight. */
  saving: readonly ReportKind[];
  /** The last schedule write's failure, per kind. */
  scheduleErrors: Partial<Record<ReportKind, string>>;
  /** The run Run now follows: started here, or found running when Settings opened. */
  active: ReportRun | null;
  starting: boolean;
  cancelling: boolean;
  /** Said above the progress line when Run report joined a run that was already going. */
  notice: string | null;
  /** The line a finished run leaves, warning tone when it failed or stopped. */
  outcome: { text: string; failed: boolean } | null;
  runError: string | null;
  /** null until report.list answers. */
  history: { reports: ReportRun[]; unread: number } | null;
  historyError: string | null;
  opened: OpenedReport | null;
};

const INITIAL: ReportsState = {
  schedules: null, schedulesError: null, saving: [], scheduleErrors: {},
  active: null, starting: false, cancelling: false, notice: null, outcome: null, runError: null,
  history: null, historyError: null, opened: null,
};

/** One reread at a time; a request while one runs queues exactly one more. */
class Coalesced {
  private running = false;
  private dirty = false;
  private readonly work: () => Promise<void>;
  constructor(work: () => Promise<void>) { this.work = work; }
  request(): void {
    if (this.running) { this.dirty = true; return; }
    this.running = true;
    void this.work().finally(() => {
      this.running = false;
      if (this.dirty) { this.dirty = false; this.request(); }
    });
  }
}

export class ReportsModel {
  private state: ReportsState = INITIAL;
  private readonly listeners = new Set<() => void>();
  private off: (() => void) | null = null;
  private offLoads: (() => void) | null = null;
  private watched: LoadWatch | null = null;
  private lastLoadId: string | null = null;
  private disposed = false;
  private mounts = 0;
  /** Parts to reread on the next mount: never read yet, or an event came while unmounted. */
  private stale = { schedules: true, history: true };
  private readonly schedulesReread = new Coalesced(() => this.readSchedules());
  private readonly historyReread = new Coalesced(() => this.readHistory());
  private readonly activeReread = new Coalesced(() => this.readActive());

  private readonly bridge: KairosBridge;
  private readonly now: () => Date;
  private readonly delay: (ms: number) => Promise<void>;
  constructor(bridge: KairosBridge, deps: ReportsDeps = {}) {
    this.bridge = bridge;
    this.now = deps.now ?? (() => new Date());
    this.delay = deps.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get current(): ReportsState { return this.state; }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): ReportsState => this.state;

  private patch(next: Partial<ReportsState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener();
  }

  /**
   * A card mounts: listen for report events (once, for the app's life), watch the app's loads,
   * and reread whatever is stale. Returns the unmount.
   */
  attach(loads?: LoadWatch): () => void {
    this.disposed = false;
    this.mounts += 1;
    if (this.off === null) this.off = this.bridge.ksp.onEvent((msg) => this.handleMessage(msg));
    if (loads !== undefined && loads !== this.watched) this.watch(loads);
    if (this.stale.schedules) this.schedulesReread.request();
    if (this.stale.history) this.historyReread.request();
    let attached = true;
    return () => {
      if (!attached) return;
      attached = false;
      this.mounts -= 1;
    };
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
      this.resync();
    });
  }

  /** Events may have been missed: reread the followed run now, and the rest now or on the next mount. */
  private resync(): void {
    if (this.state.active !== null) this.activeReread.request();
    this.need("schedules");
    this.need("history");
  }

  private need(part: "schedules" | "history"): void {
    if (this.mounts === 0) { this.stale[part] = true; return; }
    (part === "schedules" ? this.schedulesReread : this.historyReread).request();
  }

  handleMessage(msg: LoadMessage): void {
    if (this.disposed) return;
    if (msg.kind === "reload_required") { this.resync(); return; }
    const { type, payload } = eventMeaning(msg);
    if (type === "report.schedule_updated") { this.need("schedules"); return; }
    if (type !== "report.updated") return;
    if (this.state.active !== null && payload["report_id"] === this.state.active.id) this.activeReread.request();
    this.need("history");
    // Any run may move a schedule's last and next run; kairosd moves one without an event when
    // its kind is already running (packages/reports module.ts), so every report event rereads.
    this.need("schedules");
  }

  // ---- Reads -------------------------------------------------------------------------

  /**
   * A read that, before its part has ever loaded, retries an E_NOT_READY kairosd at 1, 2, then
   * 4 s while a card is mounted. Null when the card unmounted first: the part stays stale.
   */
  private async firstRead<T>(read: () => Promise<Outcome<T>>, loaded: () => boolean): Promise<Outcome<T> | null> {
    let out = await read();
    for (const ms of NOT_READY_RETRY_MS) {
      if (out.ok || out.code !== "E_NOT_READY" || loaded()) return out;
      await this.delay(ms);
      if (this.mounts === 0 || this.disposed) return null;
      out = await read();
    }
    return out;
  }

  private async readSchedules(): Promise<void> {
    this.stale.schedules = false;
    const out = await this.firstRead(() => loadSchedules(this.bridge), () => this.state.schedules !== null);
    if (out === null) { this.stale.schedules = true; return; }
    if (!out.ok) this.stale.schedules = true;
    this.patch(out.ok ? { schedules: out.value, schedulesError: null } : { schedulesError: out.error });
  }

  private async readHistory(): Promise<void> {
    this.stale.history = false;
    const out = await this.firstRead(() => listReports(this.bridge), () => this.state.history !== null);
    if (out === null) { this.stale.history = true; return; }
    if (!out.ok) { this.stale.history = true; this.patch({ historyError: out.error }); return; }
    const next: Partial<ReportsState> = { history: out.value, historyError: null };
    // Settings opened (or reloaded) while a run was going: follow it, as Focus Queue's line does.
    if (this.state.active === null && !this.state.starting) {
      const running = runningRun(out.value.reports);
      if (running !== null) next.active = running;
    }
    this.patch(next);
  }

  private async readActive(): Promise<void> {
    const active = this.state.active;
    if (active === null) return;
    const out = await getReport(this.bridge, active.id, false);
    if (this.state.active?.id !== active.id) return;
    if (!out.ok) { this.patch({ runError: out.error }); return; }
    this.follow(out.value.report);
  }

  /** Takes a fresh copy of the followed run; once it ends, its outcome line replaces the progress line. */
  private follow(run: ReportRun): void {
    if (run.phase === "running") { this.patch({ active: run, runError: null }); return; }
    this.patch({ active: null, cancelling: false, outcome: outcomeLine(run), runError: null });
    this.need("history");
    this.need("schedules");
  }

  // ---- Schedules ---------------------------------------------------------------------

  private async writeSchedule(kind: ReportKind, work: () => Promise<{ ok: true; schedule: ReportSchedule | null; removed?: string } | { ok: false; error: string }>): Promise<void> {
    if (this.state.saving.includes(kind)) return;
    const { [kind]: _cleared, ...scheduleErrors } = this.state.scheduleErrors;
    this.patch({ saving: [...this.state.saving, kind], scheduleErrors });
    const out = await work();
    const saving = this.state.saving.filter((k) => k !== kind);
    if (!out.ok) { this.patch({ saving, scheduleErrors: { ...this.state.scheduleErrors, [kind]: out.error } }); return; }
    let schedules = this.state.schedules ?? [];
    if (out.removed !== undefined) schedules = schedules.filter((s) => s.id !== out.removed);
    if (out.schedule !== null) {
      const saved = out.schedule;
      schedules = schedules.some((s) => s.id === saved.id) ? schedules.map((s) => (s.id === saved.id ? saved : s)) : [...schedules, saved];
    }
    this.patch({ saving, schedules });
  }

  /**
   * The schedule switch. On: enable the kind's schedule, or create one (scope all, 08:00, daily
   * unless `cadence` says weekly). Off: keep the schedule and its time, disabled, as Focus Queue's
   * switch keeps its run time.
   */
  setEnabled(kind: ReportKind, existing: ReportSchedule | null, enabled: boolean, cadence: Cadence = "daily"): Promise<void> {
    const change: ScheduleChange = existing === null
      ? { cadence, at_minute: DEFAULT_AT_MINUTE, weekday: cadence === "weekly" ? DEFAULT_WEEKDAY : null, enabled }
      : { cadence: existing.cadence, at_minute: existing.at_minute, weekday: existing.weekday, enabled };
    if (existing === null && !enabled) return Promise.resolve();
    return this.writeSchedule(kind, async () => {
      const out = await setSchedule(this.bridge, kind, existing?.id ?? null, change);
      return out.ok ? { ok: true, schedule: out.value } : out;
    });
  }

  /** Cadence, time, or weekday. `enabled` is left out, so kairosd keeps it. */
  reschedule(kind: ReportKind, existing: ReportSchedule, change: { cadence?: Cadence; at_minute?: number; weekday?: number }): Promise<void> {
    const cadence = change.cadence ?? existing.cadence;
    const weekday = cadence === "weekly" ? (change.weekday ?? existing.weekday ?? DEFAULT_WEEKDAY) : null;
    const next: ScheduleChange = { cadence, at_minute: change.at_minute ?? existing.at_minute, weekday };
    return this.writeSchedule(kind, async () => {
      const out = await setSchedule(this.bridge, kind, existing.id, next);
      return out.ok ? { ok: true, schedule: out.value } : out;
    });
  }

  /** Removes a schedule the card does not edit (another scope or a second one, made from the CLI). */
  removeSchedule(kind: ReportKind, scheduleId: string): Promise<void> {
    return this.writeSchedule(kind, async () => {
      const out = await deleteSchedule(this.bridge, scheduleId);
      return out.ok ? { ok: true, schedule: null, removed: scheduleId } : out;
    });
  }

  // ---- Run now -----------------------------------------------------------------------

  async run(request: GenerateRequest): Promise<void> {
    if (this.state.active !== null || this.state.starting) return;
    this.patch({ starting: true, notice: null, outcome: null, runError: null });
    const out = await generateReport(this.bridge, request, this.now());
    if (!out.ok) { this.patch({ starting: false, runError: out.error }); return; }
    // kairosd answers a run of the same kind and scope that is still going (M11 section 4 step 6).
    this.patch({ starting: false, notice: out.value.existing ? "A matching run is already going." : null });
    this.follow(out.value.report);
    this.need("history");
  }

  async cancel(): Promise<void> {
    const active = this.state.active;
    if (active === null || this.state.cancelling) return;
    this.patch({ cancelling: true, runError: null });
    const out = await cancelReport(this.bridge, active.id);
    if (!out.ok) { this.patch({ cancelling: false, runError: out.error }); return; }
    if (this.state.active?.id === active.id) this.follow(out.value.report);
  }

  // ---- Past reports ------------------------------------------------------------------

  /** Opens a run inline: its Markdown when kairosd serves it, its path otherwise. Marks it read. */
  async open(run: ReportRun): Promise<void> {
    if (this.state.opened?.id === run.id) { this.patch({ opened: null }); return; }
    const tooLarge = tooLargeToShow(run);
    this.patch({ opened: { id: run.id, report: run, markdown: null, loading: run.phase === "completed" && !tooLarge, error: null, tooLarge } });
    if (run.unread) void this.markRead(run.id);
    if (run.phase !== "completed" || tooLarge) return;
    const out = await getReport(this.bridge, run.id, true);
    if (this.state.opened?.id !== run.id) return;
    this.patch({ opened: out.ok
      ? { id: run.id, report: out.value.report, markdown: out.value.markdown, loading: false, error: null, tooLarge: false }
      : { id: run.id, report: run, markdown: null, loading: false, error: out.error, tooLarge: false } });
  }

  close(): void { this.patch({ opened: null }); }

  private async markRead(id: string): Promise<void> {
    const out = await markReportRead(this.bridge, id);
    const history = this.state.history;
    if (!out.ok) {
      if (this.state.opened?.id === id) this.patch({ opened: { ...this.state.opened, error: this.state.opened.error ?? `Not marked read: ${out.error}` } });
      return;
    }
    if (history === null) return;
    const was = history.reports.find((r) => r.id === id);
    const unread = Math.max(0, history.unread - (was?.unread === true && !out.value.unread ? 1 : 0));
    this.patch({ history: { unread, reports: history.reports.map((r) => (r.id === id ? out.value : r)) } });
  }
}
