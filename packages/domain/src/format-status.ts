// M20 section 7 rule 7: the one status formatter. The kairos CLI (outline 1.10) and every app
// surface (outline 1.9a) call formatStatus, so CLI and app text can never disagree (M20-C14).
// It reads a StatusView from 1.6's status engine (status/resolve.ts) and never re-derives state.
//   Rule 1: every status renders its source and age, plus `unverified` for an uncorroborated hook.
//   Rule 2: stale renders as stale, never as fresh.
//   Rule 3: running with unknown activity renders "running, activity unknown".
//   KAI-105: waiting_input renders "idle" or "question" by its wait reason; waiting_approval
//           renders "needs approval". A waiting_input view with no reason renders "idle":
//           no surface ever shows the raw state (the maintainer, 2026-12-03).
//   Rule 4: a verified completion shows claimed_outcome beside its validation artifacts; an
//           unverified one shows "claimed, not verified", with no attention styling.
//   KAI-127: one color rule (statusTone) beside the words. A finished turn the user has not viewed
//           reads "ready for review"; once its attention record is acknowledged it reads "idle". A
//           turn a provider ended on an error reads "error" (the maintainer, 2026-12-03).
import type { StatusView } from "./status/resolve.js";
import { statusAge } from "./status/view.js";

// ---------------------------------------------------------------- KAI-127 status colors

/**
 * KAI-127 (the maintainer, 2026-12-03): the status colors, one rule for every surface.
 *   working    blue    created, starting, or running
 *   needs-you  orange  a permission prompt, a question, or a block the agent reported itself
 *   review     green   a finished turn or a completion the user has not viewed: "ready for review"
 *   idle       gray    the same once viewed, and a runtime that is not running (sleeping, cancelled)
 *   error      red     failed, a turn the provider ended on an error, or a runtime Kairos lost
 *   stale, unknown     muted: the status is stale (rule 2) or missing
 */
export const STATUS_TONES = ["working", "needs-you", "review", "idle", "error", "stale", "unknown"] as const;
export type StatusTone = (typeof STATUS_TONES)[number];

/** The attention record fields the color rules read (M20 section 3.5); surfaces pass records as they hold them. */
export interface AttentionFacts {
  readonly kind?: unknown;
  readonly reason?: unknown;
  readonly channel?: unknown;
  readonly raised_at?: unknown;
  readonly acknowledged_at?: unknown;
  readonly updated_at?: unknown;
  readonly resolved_at?: unknown;
}

/**
 * KAI-127: provider events that end a turn on an error, such as an API, rate-limit, or sign-in
 * failure. Each manifest maps them to `blocked` (M8 section 6.1: the agent cannot proceed): Claude's
 * `StopFailure` hook and transcript `assistant:api_error`, and Kimi's `turn.ended.failed`. A channel
 * names its event last (`claude:hook:StopFailure`). A block the agent reports itself
 * (`ksp:attention.set`, `ksp:agent.report`) is not an error.
 */
export const PROVIDER_ERROR_EVENTS: readonly string[] = Object.freeze(["StopFailure", "assistant:api_error", "turn.ended.failed"]);

/** KAI-127: whether a status or attention channel names a provider's error event. */
export function isProviderErrorChannel(channel: unknown): boolean {
  return typeof channel === "string" && PROVIDER_ERROR_EVENTS.some((event) => channel.endsWith(`:${event}`));
}

/** Runtimes Kairos lost track of (M8 rows 14 and 15; M20 section 3.2's runtime_lost and epoch_mismatch). */
const LOST_ENDS: ReadonlySet<string> = new Set(["runtime_lost", "epoch_mismatch"]);

/**
 * KAI-127: a status that reads as an error: `failed` (a reported, launch, or signal failure), a turn a
 * provider ended on an error, or a runtime that ended because Kairos lost it.
 */
export function isErrorStatus(view: StatusView): boolean {
  if (view.state === "failed") return true;
  if (view.state === "blocked" && isProviderErrorChannel(view.channel)) return true;
  return view.ended !== null && LOST_ENDS.has(view.ended);
}

const timeOf = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : Number.NaN);
const isOpenRecord = (record: AttentionFacts): boolean => record.resolved_at == null;

/**
 * KAI-127: a record the user has not viewed since it last changed. `acknowledged_at` is M20's unread
 * state (section 2): a record is unread until acknowledged, and unread again once a reopen or an
 * update moves `updated_at` past the acknowledgment, which M20 section 4 then lets a new
 * acknowledgment cover.
 */
export function attentionUnread(record: AttentionFacts): boolean {
  const acknowledged = timeOf(record.acknowledged_at);
  if (Number.isNaN(acknowledged)) return true;
  return timeOf(record.updated_at) > acknowledged;
}

/**
 * KAI-127: an open, unread record of a finished turn or a completion: what viewing the agent marks
 * viewed. A question's record is not one: a question needs an answer, not a look.
 */
export function unreadReviewRecord(record: AttentionFacts): boolean {
  if (!isOpenRecord(record) || !attentionUnread(record)) return false;
  return record.kind === "completed" || (record.kind === "waiting_input" && record.reason !== "question");
}

/** The record kind a view's review state rests on, or null when the view is never review or idle by it. */
function reviewKind(view: StatusView): "waiting_input" | "completed" | null {
  if (view.state === "completed") return "completed";
  return view.state === "waiting_input" && view.wait_reason !== "question" ? "waiting_input" : null;
}

/**
 * KAI-127: a finished turn or a completion the user has not viewed yet: the agent's open record for
 * it is unread. Without records (a surface that holds none, such as the CLI's session list) it is
 * false: green claims there is something new to look at.
 */
export function awaitingReview(view: StatusView, records?: readonly AttentionFacts[] | null): boolean {
  const kind = reviewKind(view);
  return kind !== null && records != null && records.some((record) => record.kind === kind && unreadReviewRecord(record));
}

/** KAI-127: the status's color, from the view and the agent's attention records (pass them when the surface holds them). */
export function statusTone(view: StatusView | null | undefined, records?: readonly AttentionFacts[] | null): StatusTone {
  if (view == null) return "unknown";
  if (view.stale) return "stale";
  if (isErrorStatus(view)) return "error";
  switch (view.state) {
    case "created":
    case "starting":
    case "running":
      return "working";
    case "waiting_approval":
    case "blocked":
      return "needs-you";
    case "waiting_input":
      if (view.wait_reason === "question") return "needs-you";
      return awaitingReview(view, records) ? "review" : "idle";
    case "completed":
      return awaitingReview(view, records) ? "review" : "idle";
    default:
      return "idle";
  }
}

/** KAI-127: one attention record's color, by the status rule: its kind, reason, channel, and read state. */
export function attentionTone(record: AttentionFacts): StatusTone {
  switch (record.kind) {
    case "failed":
    case "runtime_fault":
      return "error";
    case "blocked":
      return isProviderErrorChannel(record.channel) ? "error" : "needs-you";
    case "waiting_input":
      if (record.reason === "question") return "needs-you";
      return attentionUnread(record) ? "review" : "idle";
    case "completed":
      return attentionUnread(record) ? "review" : "idle";
    case "requested":
      // KAI-156: a `kairos notify` notice is something to read, like a finished turn.
      if (record.reason === "notify") return attentionUnread(record) ? "review" : "idle";
      return "needs-you";
    default:
      // waiting_approval and any kind a newer daemon adds.
      return "needs-you";
  }
}

/** KAI-127: an open record that still calls for the user: any but a finished turn the user has viewed. */
export function attentionCounts(record: AttentionFacts): boolean {
  return isOpenRecord(record) && attentionTone(record) !== "idle";
}

const URGENCY: Readonly<Record<StatusTone, number>> = { error: 4, "needs-you": 3, review: 2, working: 1, idle: 0, stale: 0, unknown: 0 };

/** KAI-127: the more urgent of two tones (error, then needs-you, then review); the first on a tie. */
export function urgentTone(a: StatusTone | null, b: StatusTone | null): StatusTone | null {
  if (a === null) return b;
  if (b === null) return a;
  return URGENCY[b] > URGENCY[a] ? b : a;
}

/**
 * KAI-127: the record a badge names: the most urgent record that still counts (error, then
 * needs-you, then review), the newest among equals. Null when none counts.
 */
export function leadAttention<R extends AttentionFacts>(records: readonly R[] | null | undefined): R | null {
  let lead: R | null = null;
  for (const record of records ?? []) {
    if (!attentionCounts(record)) continue;
    if (lead === null) { lead = record; continue; }
    const rank = URGENCY[attentionTone(record)] - URGENCY[attentionTone(lead)];
    if (rank > 0 || (rank === 0 && String(record.raised_at ?? "") >= String(lead.raised_at ?? ""))) lead = record;
  }
  return lead;
}

/** KAI-127: a record's word in the status line's words, its read state and error channel included. */
export function attentionRecordWord(record: AttentionFacts): string {
  const kind = typeof record.kind === "string" ? record.kind : "attention";
  if (kind === "blocked" && isProviderErrorChannel(record.channel)) return "error";
  return attentionWord(kind, typeof record.reason === "string" ? record.reason : null, attentionUnread(record));
}

/** What surfaces show beside a completion (M8 section 9); from the `completion.get` read. */
export interface CompletionDetail {
  claimed_outcome: string;
  validation_artifacts: readonly { path: string }[];
}

export interface StatusParts {
  /** The state, with running's activity spelled out (rule 3). */
  state: string;
  source: StatusView["source"];
  /** `unverified` (rule 1) and `stale` (rule 2), in that order, when they apply. */
  markers: ("unverified" | "stale")[];
  age: string;
  /** Rule 4's completion text, or null when the view carries no completion. */
  completion: string | null;
  /** False for an unverified completion claim, which never gets attention styling (rule 4). */
  attention_styling: boolean;
}

const SEP = " · ";
/** Paths listed beside a completion before the rest are counted. */
export const COMPLETION_PATHS_SHOWN = 3;

/** Age as surfaces print it: whole seconds, minutes, hours, or days. A negative age (clock skew) prints as 0 s. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

/**
 * KAI-105 (the maintainer 2026-11-30): the waiting states' words. `waiting_input` splits by its wait reason
 * into idle (turn ended, ready for the next prompt) and question (the agent asked something), so a
 * finished turn never reads as a question. A view with no reason (an older daemon) still reads
 * "idle" (the maintainer, 2026-12-03): the raw state is a data value, never display text. KAI-127: a
 * finished turn the user has not viewed yet reads "ready for review".
 */
function waitingText(view: StatusView, review: boolean): string | null {
  if (view.state === "waiting_approval") return "needs approval";
  if (view.state !== "waiting_input") return null;
  const reason = (view as { wait_reason?: unknown }).wait_reason;
  return reason === "question" ? "question" : review ? "ready for review" : "idle";
}

/**
 * The state's display word alone — KAI-105's idle, question, and needs approval included, and
 * KAI-127's ready for review when the agent's records show an unread finished turn.
 */
export function statusStateWord(view: StatusView, records?: readonly AttentionFacts[] | null): string {
  return stateText(view, awaitingReview(view, records));
}

function stateText(view: StatusView, review: boolean): string {
  const waiting = waitingText(view, review);
  if (waiting !== null) return waiting;
  // KAI-127: a turn the provider ended on an API or access error.
  if (view.state === "blocked" && isProviderErrorChannel(view.channel)) return "error";
  if (view.state !== "running") return view.state;
  switch (view.activity) {
    case "unknown":
      return "running, activity unknown";
    case "output_recent":
      return "running, output recent";
    case "quiet":
      return "running, quiet";
    case "known":
      return "running";
  }
}

/** Rule 4's verified-completion text: the claimed outcome beside its validation artifacts. */
export function formatCompletion(detail: CompletionDetail): string {
  const paths = detail.validation_artifacts.map((a) => a.path);
  const shown = paths.slice(0, COMPLETION_PATHS_SHOWN).join(", ");
  const more = paths.length > COMPLETION_PATHS_SHOWN ? ` +${paths.length - COMPLETION_PATHS_SHOWN} more` : "";
  return `${detail.claimed_outcome}${SEP}evidence: ${shown}${more}`;
}

function completionText(view: StatusView, detail: CompletionDetail | undefined): string | null {
  if (view.completion === null) return null;
  if (!view.completion.verified) {
    return detail === undefined ? "claimed, not verified" : `claimed, not verified: ${detail.claimed_outcome}`;
  }
  if (detail === undefined) return "completion verified";
  return formatCompletion(detail);
}

/**
 * KAI-118: an attention record's state in the words status lines use (KAI-105's idle, question,
 * and needs approval), so a device notification and the pane it opens never disagree. A
 * `waiting_input` record is a question when its reason is `question`; otherwise it reads "ready for
 * review" while unread and "idle" once viewed (KAI-127). attentionRecordWord reads `unread` from
 * the record itself.
 */
export function attentionWord(kind: string, reason: string | null, unread = false): string {
  switch (kind) {
    case "waiting_input": return reason === "question" ? "question" : unread ? "ready for review" : "idle";
    case "waiting_approval": return "needs approval";
    case "requested": return reason === "notify" ? "notice" : "attention requested";
    case "runtime_fault": return joinDisplayParts(["runtime fault", ...(reason === null ? [] : [reason])]);
    default: return kind;
  }
}

/**
 * Rules 1 to 4 as parts, for surfaces that style each part. formatStatus joins exactly these.
 * `records` are the agent's attention records, when the surface holds them (KAI-127 ready for review).
 */
export function formatStatusParts(view: StatusView, now: number, detail?: CompletionDetail, records?: readonly AttentionFacts[] | null): StatusParts {
  const markers: StatusParts["markers"] = [];
  if (view.corroboration === "unverified") markers.push("unverified");
  if (view.stale) markers.push("stale");
  return {
    state: stateText(view, awaitingReview(view, records)),
    source: view.source,
    markers,
    age: formatAge(statusAge(view, now)),
    completion: completionText(view, detail),
    attention_styling: view.completion === null || view.completion.verified,
  };
}

/**
 * The status line every surface shows, such as `needs approval · hook · 3 min`. A surface that holds
 * the agent's attention records passes them, so an unviewed finished turn reads `ready for review`.
 */
export function formatStatus(view: StatusView, now: number, detail?: CompletionDetail, records?: readonly AttentionFacts[] | null): string {
  const p = formatStatusParts(view, now, detail, records);
  const line = [p.state, p.source, ...p.markers, p.age].join(SEP);
  return p.completion === null ? line : `${line}${SEP}${p.completion}`;
}

/**
 * KAI-231 (the maintainer, 2026-12-16): the status as app surfaces show it: the state and how long ago it
 * changed, such as `needs approval · 3 min`. Source, activity, and markers stay in formatStatus, which the CLI
 * prints and the app keeps in tooltips. A stale status still says so (rule 2).
 */
export function formatStateAge(view: StatusView, now: number, records?: readonly AttentionFacts[] | null): string {
  const word = view.state === "running" ? "running" : stateText(view, awaitingReview(view, records));
  const since = Date.parse(view.since);
  return joinDisplayParts([view.stale ? `${word}, stale` : word, ...(Number.isNaN(since) ? [] : [formatAge(now - since)])]);
}

/** Generic presentation separator, without status interpretation or added fields. */
export function joinDisplayParts(parts: readonly string[]): string {
  return parts.join(SEP);
}

/** Coarse host data has no resolved activity, observation time, or completion evidence. */
export interface HostStatusInput {
  state: string;
  source: string;
  age: "unknown";
  exit?: { reason?: string; exit_code?: number | null; signal?: string | null } | null;
}

/** Render only supplied host facts; never synthesize a StatusView or infer activity/age. */
export function formatHostStatus(input: HostStatusInput): string {
  const parts = [input.state, input.source, `age ${input.age}`];
  const exit = input.exit;
  if (exit) {
    const how = exit.signal ? `signal ${exit.signal}` : exit.exit_code === null || exit.exit_code === undefined ? "exit code unknown" : `exit ${exit.exit_code}`;
    parts.push(exit.reason ? `${exit.reason}, ${how}` : how);
  }
  return joinDisplayParts(parts);
}
