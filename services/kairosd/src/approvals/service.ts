// ECX-030: permission prompts across live agents, read and answered by kairosd itself.
//
// approval.list reads every live agent's screen (kairosd's own M3 snapshot) and recognises the
// provider's dialog (@kairos/domain/approval-dialog). approval.answer takes the matching ones: for
// each it takes the writer lease (an audited takeover, as a scheduled prompt does), reads the screen
// again under the lease, types the option's key only if the same dialog is still open, and then
// watches the dialog go away. Nothing here trusts agent status: a provider version outside Kairos's
// reviewed manifests reports none.
//
// A prompt with a risk (a recursive delete, a force push, Claude's own danger warning) is held:
// only a request that names its agent and sets risky answers it.
import { createHash } from "node:crypto";
import { approvalKeys, isApprovalProvider, parseApprovalDialog, type ApprovalChoice, type ApprovalDialog, type ApprovalProvider } from "@kairos/domain/approval-dialog";
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";
import type { DeliveryResult } from "../schedule/service.js";

export interface SessionKey { session_id: string; runtime_epoch: number }
/** A live agent and its terminal, as the daemon closure lists them. */
export interface LiveAgent extends SessionKey { agent_id: string; agent_title: string | null; provider: string; task_id: string; task_key: string; project_id: string }
export interface ApprovalPrompt extends SessionKey {
  dialog_id: string; agent_id: string; agent_title: string | null; provider: string; task_id: string; task_key: string;
  detail: string; options: string[]; can_always: boolean; risk: string | null; truncated: boolean;
}
/**
 * approved: the key was typed and the dialog went away. held: it has a risk and was not asked for by
 * name with risky. not_offered: no "don't ask again" option here. changed: the dialog closed or
 * changed before the key; nothing was typed. unconfirmed: the key was typed, but the dialog still
 * shows or the write's outcome is unknown. failed: nothing was typed; `note` says why.
 */
export type ApprovalOutcome = "approved" | "held" | "not_offered" | "changed" | "unconfirmed" | "failed";
export interface ApprovalResult extends ApprovalPrompt { outcome: ApprovalOutcome; note: string | null; asks_again: boolean }
export interface Unreadable { agent_id: string; task_key: string; reason: string }
export interface ApprovalFilter { agent_ids?: readonly string[]; task_id?: string; project_id?: string }
export interface ApprovalScan { prompts: ApprovalPrompt[]; scanned: number; unreadable: Unreadable[] }
export interface ApprovalAnswer { results: ApprovalResult[]; scanned: number; unreadable: Unreadable[] }

export interface ApprovalPort {
  live(): Promise<LiveAgent[]>;
  /** The session's screen rows, top to bottom. Throws when it cannot be read. */
  screen(key: SessionKey): Promise<string[]>;
  /** Types `frames` under kairosd's own lease; `authorize` runs once the lease is held, right before the first key. */
  type(key: SessionKey, frames: readonly string[], writerId: string, authorize: () => Promise<string | null>): Promise<DeliveryResult>;
  sleep(ms: number): Promise<void>;
  now(): number;
  trace(event: string, data: Record<string, unknown>): void;
}

/** Screens read, and prompts answered, at once. */
const PARALLEL = 8;
/** A desktop attach may be capturing the same session; its capture ends in well under this. */
const READ_TRIES = 5;
const READ_RETRY_MS = 120;
/** How long a typed key has to close its dialog. */
const CONFIRM_MS = 4_000;
const CONFIRM_POLL_MS = 150;
const DETAIL_CHARS = 1_200;
const RECEIPTS = 200;
const CHANGED = "the prompt changed or closed before the key was typed";

async function inParallel<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (next < items.length) { const at = next++; out[at] = await work(items[at]!); }
  }));
  return out;
}

const messageOf = (error: unknown): string => String((error as { error?: { message?: string } })?.error?.message ?? (error as Error)?.message ?? error).slice(0, 200);
const dialogId = (key: SessionKey, dialog: ApprovalDialog): string =>
  createHash("sha256").update(`${key.session_id}/${key.runtime_epoch}\n${dialog.identity}`).digest("hex").slice(0, 16);

type Found = { agent: LiveAgent; provider: ApprovalProvider; dialog: ApprovalDialog; prompt: ApprovalPrompt };

export class ApprovalService {
  readonly #port: ApprovalPort;
  /** Answers by command_id: a retried request replays its answer and never types twice. */
  readonly #receipts = new Map<string, { hash: string; answer: Promise<ApprovalAnswer> }>();

  constructor(port: ApprovalPort) { this.#port = port; }

  async #dialog(agent: LiveAgent): Promise<ApprovalDialog | null> {
    for (let attempt = 1; ; attempt += 1) {
      try { return parseApprovalDialog(agent.provider, await this.#port.screen(agent)); }
      catch (error) {
        if (attempt >= READ_TRIES) throw error;
        await this.#port.sleep(READ_RETRY_MS);
      }
    }
  }

  async #scan(filter: ApprovalFilter): Promise<{ found: Found[]; scanned: number; unreadable: Unreadable[] }> {
    const ids = filter.agent_ids === undefined ? null : new Set(filter.agent_ids);
    const agents = (await this.#port.live()).filter((a) => isApprovalProvider(a.provider)
      && (ids === null || ids.has(a.agent_id))
      && (filter.task_id === undefined || a.task_id === filter.task_id)
      && (filter.project_id === undefined || a.project_id === filter.project_id));
    const unreadable: Unreadable[] = [];
    const found = await inParallel(agents, async (agent): Promise<Found | null> => {
      try {
        const dialog = await this.#dialog(agent);
        if (dialog === null) return null;
        const prompt: ApprovalPrompt = {
          dialog_id: dialogId(agent, dialog), agent_id: agent.agent_id, agent_title: agent.agent_title, provider: agent.provider,
          task_id: agent.task_id, task_key: agent.task_key, session_id: agent.session_id, runtime_epoch: agent.runtime_epoch,
          detail: dialog.detail.join("\n").slice(0, DETAIL_CHARS), options: dialog.options.map((o) => o.slice(0, 400)),
          can_always: dialog.always !== null, risk: dialog.risk, truncated: dialog.truncated || dialog.detail.join("\n").length > DETAIL_CHARS,
        };
        return { agent, provider: agent.provider as ApprovalProvider, dialog, prompt };
      } catch (error) {
        unreadable.push({ agent_id: agent.agent_id, task_key: agent.task_key, reason: messageOf(error) });
        return null;
      }
    });
    return { found: found.filter((f): f is Found => f !== null), scanned: agents.length, unreadable };
  }

  async list(filter: ApprovalFilter = {}): Promise<ApprovalScan> {
    const { found, scanned, unreadable } = await this.#scan(filter);
    return { prompts: found.map((f) => f.prompt), scanned, unreadable };
  }

  answer(commandId: string, request: ApprovalFilter & { choice: ApprovalChoice; risky: boolean }): Promise<ApprovalAnswer> {
    const hash = JSON.stringify([request.agent_ids ?? null, request.task_id ?? null, request.project_id ?? null, request.choice, request.risky]);
    const done = this.#receipts.get(commandId);
    if (done !== undefined) {
      if (done.hash !== hash) failWith(kspError("E_IDEMPOTENCY_CONFLICT", "this command_id answered a different approval request"));
      return done.answer;
    }
    const answer = this.#answer(commandId, request);
    this.#receipts.set(commandId, { hash, answer });
    if (this.#receipts.size > RECEIPTS) this.#receipts.delete(this.#receipts.keys().next().value!);
    return answer;
  }

  async #answer(commandId: string, request: ApprovalFilter & { choice: ApprovalChoice; risky: boolean }): Promise<ApprovalAnswer> {
    const { found, scanned, unreadable } = await this.#scan(request);
    const risky = request.risky && request.agent_ids !== undefined;
    const results = await inParallel(found, async (f): Promise<ApprovalResult> => {
      const result = await this.#take(commandId, f, request.choice, risky);
      this.#port.trace("approval.answered", { command_id: commandId, agent_id: f.agent.agent_id, session_id: f.agent.session_id, dialog_id: f.prompt.dialog_id, choice: request.choice, risk: f.prompt.risk, outcome: result.outcome });
      return result;
    });
    return { results, scanned, unreadable };
  }

  async #take(commandId: string, { agent, provider, dialog, prompt }: Found, choice: ApprovalChoice, risky: boolean): Promise<ApprovalResult> {
    const end = (outcome: ApprovalOutcome, note: string | null = null, asksAgain = false): ApprovalResult => ({ ...prompt, outcome, note, asks_again: asksAgain });
    if (prompt.risk !== null && !risky) return end("held", prompt.risk);
    const frames = approvalKeys(provider, dialog, choice);
    if (frames === null) return end("not_offered", "this prompt has no \"don't ask again\" option");
    const same = async (): Promise<ApprovalDialog | null> => {
      const now = await this.#dialog(agent);
      return now !== null && dialogId(agent, now) === prompt.dialog_id ? now : null;
    };
    const sent = await this.#port.type(agent, frames, `kairosd-approval:${commandId}:${agent.session_id}`, async () => {
      const now = await same();
      // The highlight may have moved: the keys were counted from where it was.
      return now === null || now.selected !== dialog.selected ? CHANGED : null;
    });
    if (sent.outcome === "not_sent") return sent.reason === CHANGED ? end("changed", CHANGED) : end("failed", sent.reason);
    const deadline = this.#port.now() + CONFIRM_MS;
    for (;;) {
      await this.#port.sleep(CONFIRM_POLL_MS);
      try {
        const now = await this.#dialog(agent);
        if (now === null) return end("approved");
        if (dialogId(agent, now) !== prompt.dialog_id) return end("approved", null, true);
      } catch { /* the screen could not be read this time */ }
      if (this.#port.now() >= deadline) return end("unconfirmed", sent.outcome === "unknown" ? sent.reason : "the key was typed, but the prompt still shows");
    }
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** `approval.list` and `approval.answer` (approvals.schema.json), for the user's CLI only. */
export function registerApprovals(handlers: HandlerRegistry, service: () => ApprovalService | null): void {
  const ready = (): ApprovalService => service() ?? failWith(kspError("E_NOT_READY", "kairosd is still starting, or no PTY host is attached", undefined, true));
  const filterOf = (body: Record<string, unknown>): ApprovalFilter => ({
    ...(Array.isArray(body["agent_ids"]) ? { agent_ids: body["agent_ids"] as string[] } : {}),
    ...(typeof body["task_id"] === "string" ? { task_id: body["task_id"] } : {}),
    ...(typeof body["project_id"] === "string" ? { project_id: body["project_id"] } : {}),
  });
  handlers.register("approval.list", (_request, body) => ready().list(filterOf(body)));
  handlers.register("approval.answer", (request, body) => {
    if (request.readonly) failWith(kspError("E_PROTOCOL_MAJOR", "approval.answer requires a compatible writable connection"));
    const commandId = body["command_id"];
    if (typeof commandId !== "string" || !UUID.test(commandId)) return failWith(kspError("E_INVALID_ARGUMENT", "command_id must be a lowercase UUIDv7"));
    const filter = filterOf(body);
    if (Object.keys(filter).length === 0 && body["all"] !== true) failWith(kspError("E_INVALID_ARGUMENT", "name agents, a task or a project, or set all"));
    if (body["risky"] === true && filter.agent_ids === undefined) failWith(kspError("E_INVALID_ARGUMENT", "risky needs agent_ids: a risky prompt is approved by name"));
    return ready().answer(commandId, { ...filter, choice: body["choice"] === "always" ? "always" : "once", risky: body["risky"] === true });
  });
}
