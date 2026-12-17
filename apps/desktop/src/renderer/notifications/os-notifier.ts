// KAI-118: M20's native OS channel on the desktop. For each committed `attention.raised` event
// the list model routes (P11 step 4), it reads the notification settings, and when the record's
// class has "This Mac" on it claims the record with kairosd (`notification.claim`). Only a winning
// claim shows a banner, so each record shows at most once across app restarts, reconnect replays,
// and two apps on one daemon. Floods coalesce through the shared FloodGate, and each banner's
// outcome goes back as a receipt (`notification.report`).
//
// Nothing here touches focus or navigation (master plan M20: notifications never steal focus).
// A click comes back through `bridge.notifications.onClick`; App.tsx opens the agent then.
import {
  FloodGate,
  channelsFor,
  floodText,
  notificationText,
  notifyContextFrom,
  readNotifySettings,
  type NotifyRecord,
} from "@kairos/domain/notifications";
import { orchestratorHolds, orchestratorHoldSettings } from "@kairos/domain/qchat";
import type { KairosBridge, LoadMessage } from "../bridge.js";
import { eventMeaning } from "../load.js";
import { uuidv7 } from "../uuid.js";

export type OsNotifierOptions = {
  bridge: KairosBridge;
  log?: (line: string) => void;
  now?: () => number;
  schedule?: (run: () => void, ms: number) => () => void;
};

type TaskRead = { task?: { title: string; agents?: { agent_id: string; title?: string | null; provider: string; cli?: string | null }[] } };

export class OsNotifier {
  readonly #bridge: KairosBridge;
  readonly #log: (line: string) => void;
  readonly #gate: FloodGate<NotifyRecord>;
  readonly #seen = new Set<string>();
  readonly stats = { considered: 0, claimed: 0, shown: 0, failed: 0 };

  constructor(options: OsNotifierOptions) {
    this.#bridge = options.bridge;
    this.#log = options.log ?? (() => {});
    this.#gate = new FloodGate<NotifyRecord>({
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
      deliver: (record) => void this.#show([record]),
      deliverMany: (records) => void this.#show(records),
    });
  }

  /** Feed every routed list-model event here; only `attention.raised` does anything. */
  handle(msg: LoadMessage & { kind: "event" }): void {
    const { type, payload } = eventMeaning(msg);
    if (type !== "attention.raised" || typeof payload["attention_id"] !== "string") return;
    // A replay in this session skips the round trip; the claim is what guarantees once.
    if (this.#seen.has(payload["attention_id"])) return;
    this.#seen.add(payload["attention_id"]);
    if (this.#seen.size > 2_000) this.#seen.delete(this.#seen.values().next().value!);
    void this.consider(payload as unknown as NotifyRecord).catch((error: unknown) => this.#log(`notify: ${(error as Error).message}`));
  }

  /** Claims and queues one record when its class has the OS channel on. */
  async consider(record: NotifyRecord): Promise<void> {
    if (this.#bridge.notifications === undefined) return;
    this.stats.considered += 1;
    const view = await this.#bridge.ksp.call("settings.get", {}) as { settings?: Record<string, unknown> };
    if (!channelsFor(record, readNotifySettings(view.settings)).includes("os")) return;
    // KAI-154: while the QChat Orchestrator watches (and Quiet is on), it handles a stopped agent first.
    if (orchestratorHolds(record, orchestratorHoldSettings(view.settings))) return;
    const claim = await this.#bridge.ksp.call("notification.claim", { command_id: uuidv7(), attention_id: record.attention_id, channel: "os" });
    if (claim["claimed"] !== true) return;
    this.stats.claimed += 1;
    this.#gate.offer(record);
  }

  /** Shows what the flood gate still holds (window hide or unload). */
  flush(): void { this.#gate.flush(); }

  async #show(records: NotifyRecord[]): Promise<void> {
    const last = records.at(-1)!;
    const text = records.length === 1 ? notificationText(last, await this.#context(last)) : floodText(records);
    let outcome: "shown" | "failed" = "shown";
    let detail: string | null = null;
    try {
      await this.#bridge.notifications!.show({ title: text.title, body: text.body, attention_id: last.attention_id, agent_id: last.agent_id, task_id: last.task_id });
      this.stats.shown += 1;
    } catch (error) {
      outcome = "failed";
      detail = String((error as Error)?.message ?? error).slice(0, 300);
      this.stats.failed += 1;
      this.#log(`notify: banner not shown: ${detail}`);
    }
    for (const record of records) {
      await this.#bridge.ksp.call("notification.report", { command_id: uuidv7(), attention_id: record.attention_id, channel: "os", outcome, detail })
        .catch((error: unknown) => this.#log(`notify: receipt not recorded: ${(error as Error).message}`));
    }
  }

  async #context(record: NotifyRecord) {
    if (record.task_id === null) return {};
    try {
      const read = await this.#bridge.ksp.call("task.get", { task_id: record.task_id }) as TaskRead;
      return notifyContextFrom(read.task ?? null, record.agent_id);
    } catch {
      return {};
    }
  }
}

/** KAI-156: a clicked notice banner opens its attached file: the task's project, then the document. */
export type NoticeTarget = { projectId: string | null; taskId: string; path: string; name: string };

/** The attached file of a clicked `kairos notify` banner, or null (not a notice, or no file). */
export async function noticeTarget(bridge: KairosBridge, attentionId: string, taskId: string | null): Promise<NoticeTarget | null> {
  if (taskId === null) return null;
  const read = await bridge.ksp.call("task.get", { task_id: taskId }) as { task?: { project_id?: unknown; attention?: Record<string, unknown>[] } };
  const record = (read.task?.attention ?? []).find((r) => r["attention_id"] === attentionId);
  const file = (record?.["notice"] as { file?: { path?: unknown; name?: unknown } | null } | undefined)?.file;
  if (record === undefined || typeof file?.path !== "string") return null;
  return { projectId: typeof read.task?.project_id === "string" ? read.task.project_id : null, taskId, path: file.path, name: String(file.name ?? file.path) };
}

/** What App.tsx needs to open a clicked banner's agent: its task's project, then the agent. */
export type OpenTarget = { projectId: string | null; agentId: string };

/** Resolves a clicked banner to the project to select and the agent to open; null for a host record. */
export async function clickTarget(bridge: KairosBridge, agentId: string | null, taskId: string | null): Promise<OpenTarget | null> {
  if (agentId === null) return null;
  let task = taskId;
  if (task === null) {
    const read = await bridge.ksp.call("agent.get", { agent_id: agentId }) as { agent?: { task_id?: unknown } };
    task = typeof read.agent?.task_id === "string" ? read.agent.task_id : null;
  }
  if (task === null) return { projectId: null, agentId };
  const read = await bridge.ksp.call("task.get", { task_id: task }) as { task?: { project_id?: unknown } };
  return { projectId: typeof read.task?.project_id === "string" ? read.task.project_id : null, agentId };
}
