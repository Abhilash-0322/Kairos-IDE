// The automatic capture feed (M6 sections 3, 4.1, 4.2; KAI-088 lane 3): turns agent events that
// kairosd already receives into P4 `CaptureItem`s and submits them to the context service's
// capture engine (lane 1, ContextService.capture).
//
// Origins (M6 section 4.2, "Injection and secrets"):
// - A user prompt the provider's Kairos-owned hook reports is `prompt_capture`, origin `user`.
//   Only the hook token path may call `prompt`; the agent's report token never claims `user`.
// - A summary the agent reports about its own work (stage or completion) is `agent_event`,
//   origin `agent`.
// - Text an agent relays from a tool or a repository file must be submitted as `tool_output` or
//   `repo_content`, never as `agent`, so the classifier treats it as data (R_INJECTION on any
//   directive). `relay` is that path.
//
// The feed never blocks agent work and never fails the caller: submission is fire-and-forget,
// target resolution runs off the caller's path, and every error is traced, not thrown. Prompt
// text is passed to the engine only; the feed never stores or traces it (prompt contents are
// never recorded, master plan P5, the token analytics pipeline; trust review mitigation M5).
import { PLACEMENT_V1_PROVISIONAL_ID, PLACEMENT_V1_VERSION, placementClassify, type CaptureItem, type PlacementStages } from "@kairos/context";

/**
 * The production capture classifier: KAI-025's placement-v1, unchanged and PROVISIONAL while the
 * 97% gate (M6-C1, M6-C2) stays open (the maintainer, 2026-11-24). Receipts carry its provisional id.
 */
export const PROVISIONAL_CAPTURE_CLASSIFIER: { classify: PlacementStages["classify"]; placer: { id: string; version: string } } = {
  classify: placementClassify,
  placer: { id: PLACEMENT_V1_PROVISIONAL_ID, version: PLACEMENT_V1_VERSION },
};

export type CaptureOrigin = CaptureItem["origin"];

/** Who an event came from: the task key is the `task` target (M6 section 3); project_id is the project UUID. */
export type CaptureScope = { task_key: string; project_id: string; agent_id: string | null };

/** Bounds one item's text before classification; longer text cannot become a 200-character fact anyway. */
export const CAPTURE_TEXT_MAX = 8000;

export interface CaptureFeedOptions {
  /** The context service's submit hook, or null before it exists. Must return at once. */
  submit: () => ((item: CaptureItem) => void) | null;
  /** Resolves a Kairos session to its task key, project, and agent. Null when unknown. */
  resolve(sessionId: string): Promise<CaptureScope | null>;
  newId(): string;
  trace(event: string, fields: object): void;
  /**
   * Stores one typed user prompt (KAI-088 decision D1; lane 1's ContextService.recordUserPrompt,
   * which reads `capture.store_user_prompts` per call). Omitted: prompts are captured, not stored.
   * A failure is traced and never stops capture.
   */
  storePrompt?: (record: StoredPromptInput) => Promise<unknown>;
}

/** What the hook sink reports for one UserPromptSubmit (services/kairosd/src/ksp/observations.ts). */
export type UserPromptInput = {
  session_id: string;
  runtime_epoch: number;
  agent_id: string;
  task_id: string;
  provider: string;
  received_at: number;
  text: string;
  truncated: boolean;
};

/** The store port's row input: the hook report plus the resolved project. */
export type StoredPromptInput = UserPromptInput & { project_id: string };

export interface CaptureFeed {
  /** A user prompt reported by the Kairos-owned hook for this session (origin `user`). */
  prompt(sessionId: string, text: string): void;
  /** The hook sink's port: stores the typed prompt (when a store is wired), then captures it. */
  userPrompt(report: UserPromptInput): void;
  /**
   * A stage or completion summary the agent reported (origin `agent`). `from` is the reporting
   * session, or the scope when the caller already resolved it; `itemId` keeps a stable id
   * (for example `completion:<id>`).
   */
  report(from: string | CaptureScope, text: string, itemId?: string): void;
  /** Text relayed from a tool or a repository file: data, never instructions. */
  relay(sessionId: string, origin: "tool_output" | "repo_content", text: string): void;
  /** Resolves when every submission started so far has reached the engine (tests only). */
  settled(): Promise<void>;
}

/** Builds one capture item, or null when the text is empty after trimming. Pure, for tests. */
export function captureItem(
  itemId: string,
  source: "prompt_capture" | "agent_event",
  origin: CaptureOrigin,
  text: string,
  scope: CaptureScope,
): CaptureItem | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  return {
    item_id: itemId,
    source,
    origin,
    text: trimmed.length > CAPTURE_TEXT_MAX ? trimmed.slice(0, CAPTURE_TEXT_MAX) : trimmed,
    context: { task_id: scope.task_key, project_id: scope.project_id, agent_id: scope.agent_id },
  };
}

export function createCaptureFeed(options: CaptureFeedOptions): CaptureFeed {
  const inflight = new Set<Promise<void>>();

  function feed(
    from: string | CaptureScope,
    source: "prompt_capture" | "agent_event",
    origin: CaptureOrigin,
    text: unknown,
    itemId?: string,
    before?: (scope: CaptureScope) => Promise<void>,
  ): void {
    if (typeof text !== "string" || text.trim() === "") return;
    const sessionId = typeof from === "string" ? from : null;
    const job = (async () => {
      const submit = options.submit();
      if (submit === null) {
        options.trace("context.capture_feed_skipped", { session_id: sessionId, source, reason: "context service not ready" });
        return;
      }
      const scope = typeof from === "string" ? await options.resolve(from) : from;
      if (scope === null) {
        options.trace("context.capture_feed_skipped", { session_id: sessionId, source, reason: "session has no task" });
        return;
      }
      if (before !== undefined) {
        try {
          await before(scope);
        } catch (error) {
          options.trace("context.user_prompt_store_failed", { session_id: sessionId, message: (error as Error).message });
        }
      }
      const item = captureItem(itemId ?? options.newId(), source, origin, text, scope);
      if (item === null) return;
      submit(item);
      options.trace("context.capture_fed", { item_id: item.item_id, source, origin, task_id: scope.task_key });
    })().catch((error: unknown) => {
      options.trace("context.capture_feed_failed", { session_id: sessionId, source, message: (error as Error).message });
    });
    inflight.add(job);
    void job.finally(() => inflight.delete(job));
  }

  return {
    prompt: (sessionId, text) => feed(sessionId, "prompt_capture", "user", text),
    userPrompt: (report) => {
      const store = options.storePrompt;
      feed(report.session_id, "prompt_capture", "user", report.text, undefined,
        store === undefined ? undefined : async (scope) => void (await store({ ...report, project_id: scope.project_id })));
    },
    report: (from, text, itemId) => feed(from, "agent_event", "agent", text, itemId),
    relay: (sessionId, origin, text) => feed(sessionId, "agent_event", origin, text),
    async settled() {
      while (inflight.size > 0) await Promise.all([...inflight]);
    },
  };
}

interface ScopeReads {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

/** Session -> agent -> task, through the M5 domain queries kairosd already serves. */
export function storageScopeResolver(storage: ScopeReads): (sessionId: string) => Promise<CaptureScope | null> {
  return async (sessionId) => {
    const session = await storage.query<{ agent_id: string } | null>("session.get", { session_id: sessionId });
    if (session === null) return null;
    const agent = await storage.query<{ agent_id: string; task_id: string } | null>("agent.get", { agent_id: session.agent_id });
    if (agent === null) return null;
    const task = await storage.query<{ key: string; project_id: string } | null>("task.get", { task_id: agent.task_id });
    if (task === null) return null;
    return { task_key: task.key, project_id: task.project_id, agent_id: agent.agent_id };
  };
}
