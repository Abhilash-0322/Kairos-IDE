// KAI-154 (the maintainer, 2026-12-06): the Mac banner for "Orchestrator needs you". kairosd keeps the
// QChat Orchestrator's escalations (they are not attention records) and sends their email and
// iMessage itself; this window shows the banner. It long-polls `qchat.get` with `summary` (no
// messages) only while Watch agents is on and the Orchestrator row has This Mac on, so a default app
// still sends nothing while idle (M16-C4). It reads settings once at start, then again only when the
// renderer saves an Orchestrator or notification setting (onOrchestratorSettings).
//
// An escalation open when the poll starts is not announced again; each new one shows one banner, and
// a click opens the agent it names (App.tsx's banner click).
import { joinDisplayParts } from "@kairos/domain/format-status";
import { channelsForClass, readNotifySettings } from "@kairos/domain/notifications";
import { escalationNotice, orchestratorHoldSettings } from "@kairos/domain/qchat";
import { errorCode } from "../api/analytics.js";
import type { KairosBridge } from "../bridge.js";
import { lookingSource, onOrchestratorSettings, parseQChatState, publishLooking, QCHAT_WAIT_MS, type QChatEscalationView } from "../qchat/model.js";

/** The pause after a failed read. */
const RETRY_MS = 10_000;
/** An unchanged answer faster than this did not wait, so the next read pauses first. */
const MIN_WAITED_MS = 1_000;

export type OrchestratorNotifierOptions = {
  bridge: KairosBridge;
  log?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number, wake: { cancel?: () => void }) => Promise<void>;
};

/** Whether this Mac should show the Orchestrator's banners, from settings.get's body. */
export function orchestratorBannersOn(settings: Record<string, unknown> | undefined): boolean {
  return orchestratorHoldSettings(settings).watch && channelsForClass("orchestrator", readNotifySettings(settings)).includes("os");
}

export class OrchestratorNotifier {
  readonly #bridge: KairosBridge;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  readonly #sleep: (ms: number, wake: { cancel?: () => void }) => Promise<void>;
  /** Escalation ids already announced or open when the poll began. */
  readonly #seen = new Set<string>();
  #generation = 0;
  #running = false;
  #wake: { cancel?: () => void } = {};
  #offSettings: (() => void) | null = null;
  #stopped = false;
  /** KAI-165: while it polls, its states feed the Supervise pane's Orchestrator highlight. */
  #source: (() => void) | null = null;
  readonly stats = { reads: 0, shown: 0 };

  constructor(options: OrchestratorNotifierOptions) {
    this.#bridge = options.bridge;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms, wake) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake.cancel = () => { clearTimeout(timer); resolve(); };
    }));
  }

  get running(): boolean { return this.#running; }

  /** Reads the switches now and whenever the renderer saves one. */
  start(): void {
    this.#offSettings = onOrchestratorSettings(() => { void this.check(); });
    void this.check();
  }

  stop(): void {
    this.#stopped = true;
    this.#offSettings?.();
    this.#halt();
  }

  /** Starts or stops the poll from the current settings. */
  async check(): Promise<void> {
    if (this.#stopped || this.#bridge.notifications === undefined) return;
    let on = false;
    try {
      const view = await this.#bridge.ksp.call("settings.get", {}) as { settings?: Record<string, unknown> };
      on = orchestratorBannersOn(view.settings);
    } catch (error) {
      this.#log(`orchestrator: settings not read: ${(error as Error).message}`);
      return;
    }
    if (on && !this.#running) this.#begin();
    else if (!on && this.#running) this.#halt();
  }

  #begin(): void {
    this.#running = true;
    this.#generation += 1;
    this.#source = lookingSource();
    void this.#loop(this.#generation);
  }

  #halt(): void {
    this.#running = false;
    this.#generation += 1;
    this.#seen.clear();
    this.#wake.cancel?.();
    this.#source?.();
    this.#source = null;
  }

  async #loop(generation: number): Promise<void> {
    let revision: number | undefined;
    let first = true;
    while (this.#running && generation === this.#generation) {
      const started = this.#now();
      let pause = 0;
      try {
        const body = await this.#bridge.ksp.call("qchat.get", {
          summary: true, ...(revision === undefined ? {} : { revision, wait_ms: QCHAT_WAIT_MS }),
        });
        if (generation !== this.#generation) return;
        this.stats.reads += 1;
        const state = parseQChatState(body);
        if (state === null || state.orchestrator === null) { this.#halt(); return; } // An older kairosd: nothing to watch.
        if (!state.orchestrator.watch) { this.#halt(); return; } // Watch went off elsewhere (the CLI, another window).
        publishLooking(state);
        const open = state.orchestrator.escalations;
        if (first) for (const e of open) this.#seen.add(e.escalation_id);
        else await this.#announce(open.filter((e) => !this.#seen.has(e.escalation_id)));
        first = false;
        if (state.revision === revision && this.#now() - started < MIN_WAITED_MS) pause = 3_000;
        revision = state.revision;
      } catch (error) {
        if (generation !== this.#generation) return;
        const code = errorCode(error);
        if (code === "E_UNKNOWN_TYPE" || code === "E_IPC_DENIED" || code === "E_ROLE_FORBIDDEN") { this.#halt(); return; }
        pause = RETRY_MS;
      }
      if (pause > 0) {
        this.#wake = {};
        await this.#sleep(pause, this.#wake);
      }
    }
  }

  async #announce(fresh: QChatEscalationView[]): Promise<void> {
    if (fresh.length === 0) return;
    for (const e of fresh) this.#seen.add(e.escalation_id);
    if (this.#seen.size > 500) this.#seen.delete(this.#seen.values().next().value!);
    // Newest first from kairosd; one banner each, oldest first, at most three, then one summary.
    const ordered = [...fresh].reverse();
    const shown = ordered.length > 3 ? ordered.slice(-2) : ordered;
    const notices = shown.map((e) => ({ e, text: escalationNotice(e) }));
    if (ordered.length > 3) {
      const lead = ordered[0]!;
      notices.unshift({ e: lead, text: { title: `Orchestrator needs you on ${ordered.length} items`, body: joinDisplayParts(ordered.slice(0, -2).map((e) => [e.task_key, e.text].filter(Boolean).join(": "))).slice(0, 300) } });
    }
    for (const { e, text } of notices) {
      try {
        await this.#bridge.notifications!.show({ title: text.title, body: text.body, attention_id: e.escalation_id, agent_id: e.agent_id, task_id: null });
        this.stats.shown += 1;
      } catch (error) {
        this.#log(`orchestrator: banner not shown: ${(error as Error).message}`);
      }
    }
  }
}
