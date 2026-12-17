// KAI-195: what this Mac owes a drain, shared by Settings › Updates and the title-bar pill (the maintainer,
// 2026-12-15: out of Focus, into Updates and Settings). A plain class with subscribe/current like
// SyncStore, so tests drive it with a fake bridge.
// It reads install.status when the app is ready, when the window regains focus, when Settings ›
// Updates opens, on Check again, and, while a drain job exists, when kairosd says the build queue
// moved (schedule.updated), so "waiting" turns into "running" by itself. It never polls (M16-C4, no-polling-30). An older kairosd, or a
// connection that may not read install.status, marks it unsupported: the pill hides and the card says so.
import type { KairosBridge } from "../bridge.js";
import { runCommand } from "../commands.js";
import { eventMeaning } from "../load.js";

export type DrainCommit = { sha: string; subject: string; tasks: string[]; reasons: string[] };
export type InstallStatus = {
  available: boolean;
  note: string | null;
  repository: string | null;
  target: string | null;
  last_drain: { commit: string; finished: string | null } | null;
  drain_owed: boolean;
  commits: DrainCommit[];
  /** KAI-246: `waiting` while the job is queued behind `ahead`; absent from an older kairosd. */
  job: { running: boolean; log: string | null; waiting?: boolean; ahead?: string[]; expected_start?: string | null; expected_end?: string | null };
  checked_at: string;
};

export type DrainPhase = { kind: "idle" } | { kind: "confirm" } | { kind: "busy" } | { kind: "started"; message: string; log: string | null } | { kind: "refused" | "failed"; message: string };

export type UpdatesView = {
  status: InstallStatus | null;
  checking: boolean;
  unsupported: boolean;
  /** The last read failure; the next good read clears it. */
  error: string | null;
  phase: DrainPhase;
};

const UNSUPPORTED: ReadonlySet<unknown> = new Set(["E_UNKNOWN_TYPE", "E_IPC_DENIED", "E_ROLE_FORBIDDEN", "E_PROTOCOL_MAJOR"]);

export class UpdatesStore {
  #view: UpdatesView = { status: null, checking: false, unsupported: false, error: null, phase: { kind: "idle" } };
  readonly #listeners = new Set<() => void>();
  #read = 0;
  private readonly bridge: KairosBridge;

  constructor(bridge: KairosBridge) { this.bridge = bridge; }

  get current(): UpdatesView { return this.#view; }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #patch(next: Partial<UpdatesView>): void {
    this.#view = { ...this.#view, ...next };
    for (const listener of this.#listeners) listener();
  }

  /** Reads once, then on each window focus, until the returned stop runs. */
  start(target: Pick<Window, "addEventListener" | "removeEventListener"> = window): () => void {
    const onFocus = (): void => { void this.refresh(); };
    void this.refresh();
    target.addEventListener("focus", onFocus);
    const off = this.bridge.ksp.onEvent((msg) => {
      if (msg.kind === "event" && this.#view.status?.job.running === true && eventMeaning(msg).type === "schedule.updated") void this.refresh();
    });
    return () => { off(); target.removeEventListener("focus", onFocus); };
  }

  /** Reads install.status; `maxAge` 0 makes kairosd recompute instead of reusing its last minute's answer. */
  async refresh(maxAge?: number): Promise<void> {
    const read = ++this.#read;
    this.#patch({ checking: true });
    try {
      const status = await this.bridge.ksp.call("install.status", maxAge === undefined ? {} : { max_age_ms: maxAge }) as unknown as InstallStatus;
      if (read !== this.#read) return;
      // A started drain's message stays until a later read finds its job over.
      const over = this.#view.phase.kind === "started" && this.#view.status?.job.running === true && !status.job.running;
      this.#patch({ status, checking: false, unsupported: false, error: null, ...(over ? { phase: { kind: "idle" } } : {}) });
    } catch (error) {
      if (read !== this.#read) return;
      if (UNSUPPORTED.has((error as { code?: unknown }).code)) this.#patch({ checking: false, unsupported: true, error: null });
      else this.#patch({ checking: false, error: (error as Error).message });
    }
  }

  ask(): void { this.#patch({ phase: { kind: "confirm" } }); }
  cancel(): void { this.#patch({ phase: { kind: "idle" } }); }

  /** Starts the drain: this press is the maintainer's approval of it (master plan section 5.1). */
  async drain(): Promise<void> {
    const expected = this.#view.status?.target ?? null;
    if (expected === null || this.#view.phase.kind === "busy") return;
    this.#patch({ phase: { kind: "busy" } });
    try {
      await runCommand({
        type: "install.drain",
        progressLabel: "Starting the drain…",
        call: (type, body) => this.bridge.ksp.call(type, body),
        body: (commandId) => ({ command_id: commandId, expected }),
        onPhase: (p) => {
          if (p.phase === "failed") this.#patch({ phase: { kind: "failed", message: p.message } });
          else if (p.phase === "done") {
            const body = p.body as { started?: boolean; message?: string; log?: string | null };
            this.#patch({ phase: body.started === true
              ? { kind: "started", message: body.message ?? "Drain started.", log: body.log ?? null }
              : { kind: "refused", message: body.message ?? "The drain did not start." } });
            void this.refresh(0);
          }
        },
      });
    } catch (reason) {
      this.#patch({ phase: { kind: "failed", message: (reason as Error).message } });
    }
  }
}

export type DrainState = "checking" | "unsupported" | "unknown" | "none" | "needed" | "waiting" | "running";

/** The one state both views show. `unknown` covers a checkout kairosd cannot read and a failed first read. */
export function drainState(view: UpdatesView): DrainState {
  const { status } = view;
  if (view.unsupported) return "unsupported";
  if (status?.job.running === true && status.job.waiting === true) return "waiting";
  if (status?.job.running === true || view.phase.kind === "started") return "running";
  if (status === null) return view.error === null ? "checking" : "unknown";
  if (status.drain_owed) return "needed";
  return status.available && status.note === null ? "none" : "unknown";
}

/** The owed tasks, in commit order, each once. */
export const drainTasks = (status: InstallStatus): string[] => [...new Set(status.commits.flatMap((c) => c.tasks))];

/** The title-bar pill: only while a drain is needed, waiting or running. */
export function updatesPill(view: UpdatesView): { text: string; tone: "attention" | "busy" } | null {
  const state = drainState(view);
  if (state === "waiting") return { text: "Drain waiting", tone: "busy" };
  if (state === "running") return { text: "Drain running", tone: "busy" };
  if (state === "needed") return { text: `Drain needed · ${view.status!.commits.length}`, tone: "attention" };
  return null;
}
