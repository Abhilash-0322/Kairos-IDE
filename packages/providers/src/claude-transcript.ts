// The Claude Code transcript source (KAI-105): the JSONL file Claude writes per conversation at
// `<claude home>/projects/<cwd slug>/<session_id>.jsonl`. Read-only. Only record types, ids, and
// timestamps are kept; message, prompt, and tool text never leave this module (trust review M5).
// It catches what Claude's hooks cannot: an Esc interrupt (no Interrupt hook exists in 2.1.332),
// and it corroborates a `Stop` hook with the turn-end record (M8 section 8.3 rule 8).
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { makeObservation, type Observation, type RuntimeState, type StatusPolicy } from "@kairos/domain";
import type { TranscriptContext, TranscriptLocation, TranscriptReader, TranscriptSource } from "./adapter.js";
import { gatedValue, statusPolicyFor, type ManifestEntry } from "./manifest.js";

/** Any RFC 4122 layout; Claude mints v4 ids and accepts any valid UUID for `--session-id`. */
export const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Claude's own cap on a project folder name before it appends a hash (binary 2.1.332, `eU`). */
const SLUG_MAX = 200;
const MAX_LINE = 1 << 20;
/** The most bytes one poll reads; the rest waits for the next poll. */
const MAX_POLL_BYTES = 8 << 20;

/**
 * The conversation id Kairos gives a fresh launch: derived from the runtime, so kairosd can find the
 * transcript before any hook arrives, and a relaunch (a new epoch) starts a new conversation.
 * Formatted as an RFC 4122 version 4 UUID, which `--session-id` requires.
 */
export function claudeSessionIdFor(sessionId: string, runtimeEpoch: number): string {
  const h = createHash("sha256").update(`kairos:claude-session:${sessionId}:${runtimeEpoch}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x40;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/** Claude's project folder name: every character outside [A-Za-z0-9] becomes `-` (binary 2.1.332, `w`). */
export const claudeProjectSlug = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, "-");

/**
 * Where Claude writes this conversation. A slug longer than 200 characters carries a hash suffix
 * Kairos does not compute, so the folder is found by its 200-character prefix and the file name.
 */
export function claudeTranscriptPath(claudeHome: string, cwd: string, sessionId: string, list: (dir: string) => string[] = (d) => readdirSync(d)): string | null {
  if (!CLAUDE_SESSION_ID.test(sessionId)) return null;
  const projects = join(claudeHome, "projects");
  const slug = claudeProjectSlug(cwd);
  if (slug.length <= SLUG_MAX) return join(projects, slug, `${sessionId}.jsonl`);
  try {
    const prefix = `${slug.slice(0, SLUG_MAX)}-`;
    const dirs = list(projects).filter((d) => d.startsWith(prefix));
    for (const dir of dirs) if (list(join(projects, dir)).includes(`${sessionId}.jsonl`)) return join(projects, dir, `${sessionId}.jsonl`);
  } catch {
    /* No projects folder yet. */
  }
  return null;
}

/** The record kinds this parser names. Its `provider_state` is always one of these. */
export type ClaudeRecordKind =
  | "user:prompt"
  | "user:tool_result"
  | "user:interrupted"
  | "assistant:in_turn"
  | "assistant:ask_user"
  | "assistant:end_turn"
  | "assistant:api_error"
  | "system:turn_duration";

export interface ClaudeTranscriptLine {
  observation: Observation | null;
  /** The record's own `sessionId`, when it names one. */
  session_id: string | null;
  problem: string | null;
}

const INTERRUPTED = /^\[Request interrupted by user[^\]]*\]$/;

function firstText(message: Record<string, unknown> | null): string | null {
  const content = message?.["content"];
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const first = content.find((c) => typeof c === "object" && c !== null && (c as Record<string, unknown>)["type"] === "text") as Record<string, unknown> | undefined;
    return typeof first?.["text"] === "string" ? first["text"] : null;
  }
  return null;
}

function contentTypes(message: Record<string, unknown> | null): { types: Set<string>; tools: Set<string> } {
  const types = new Set<string>();
  const tools = new Set<string>();
  const content = message?.["content"];
  if (Array.isArray(content)) {
    for (const c of content) {
      if (typeof c !== "object" || c === null) continue;
      const block = c as Record<string, unknown>;
      if (typeof block["type"] === "string") types.add(block["type"]);
      if (block["type"] === "tool_use" && typeof block["name"] === "string") tools.add(block["name"]);
    }
  }
  return { types, tools };
}

/**
 * Classifies one record. Text is read only to recognize Claude's fixed interrupt marker and the
 * shape of a human prompt; it is never copied into the result.
 */
export function classifyClaudeRecord(record: Record<string, unknown>): ClaudeRecordKind | null {
  if (record["isSidechain"] === true) return null; // A subagent's own records (section 3.4).
  const type = record["type"];
  const message = typeof record["message"] === "object" && record["message"] !== null ? (record["message"] as Record<string, unknown>) : null;
  if (type === "system") return record["subtype"] === "turn_duration" ? "system:turn_duration" : null;
  if (type === "user") {
    const text = firstText(message);
    if (typeof record["interruptedMessageId"] === "string" || (text !== null && INTERRUPTED.test(text.trim()))) return "user:interrupted";
    if (record["isMeta"] === true || record["isCompactSummary"] === true) return null;
    if (record["toolUseResult"] !== undefined || contentTypes(message).types.has("tool_result")) return "user:tool_result";
    const origin = record["origin"];
    if (typeof origin === "object" && origin !== null) return (origin as Record<string, unknown>)["kind"] === "human" ? "user:prompt" : null;
    const trimmed = text?.trim() ?? "";
    if (trimmed === "" || ["<command-", "<local-command", "<task-notification"].some((p) => trimmed.startsWith(p))) return null;
    return "user:prompt";
  }
  if (type === "assistant") {
    if (record["isApiErrorMessage"] === true) return "assistant:api_error";
    const { tools } = contentTypes(message);
    if (tools.has("AskUserQuestion")) return "assistant:ask_user";
    const stop = message?.["stop_reason"];
    if (stop === "end_turn" || stop === "stop_sequence") return "assistant:end_turn";
    return "assistant:in_turn";
  }
  return null;
}

/** Turn-end kinds; their observation is marked `ends: "turn"` like Codex's rollout turn ends. */
const TURN_ENDS: ReadonlySet<ClaudeRecordKind> = new Set(["user:interrupted", "system:turn_duration"]);

function transcriptMap(entry: ManifestEntry): Readonly<Record<string, RuntimeState>> {
  return gatedValue(entry.status_sources.find((s) => s.kind === "transcript")?.maps_to_runtime_states) ?? {};
}

/**
 * Parses one line for one conversation. A record of another conversation, a subagent's record, an
 * unknown record type, or a record older than `notBefore` (history from before this generation)
 * records nothing. Only a malformed line is a problem.
 */
export function parseClaudeTranscriptLine(
  line: string,
  binding: { session_id: string; runtime_epoch: number },
  entry: ManifestEntry,
  received_at: number,
  options: { sessionId?: string | null; notBefore?: number; policy?: StatusPolicy } = {},
): ClaudeTranscriptLine {
  const none: ClaudeTranscriptLine = { observation: null, session_id: null, problem: null };
  if (line.trim() === "") return none;
  if (line.length > MAX_LINE) return { ...none, problem: "line too long" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ...none, problem: "not JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ...none, problem: "not an object" };
  const record = parsed as Record<string, unknown>;
  const sid = typeof record["sessionId"] === "string" && CLAUDE_SESSION_ID.test(record["sessionId"]) ? record["sessionId"] : null;
  if (options.sessionId && sid !== null && sid !== options.sessionId) return none;
  const kind = classifyClaudeRecord(record);
  if (kind === null) return { ...none, session_id: sid };
  const at = typeof record["timestamp"] === "string" ? Date.parse(record["timestamp"]) : Number.NaN;
  if (!Number.isFinite(at)) return { ...none, session_id: sid, problem: `${kind} has no timestamp` };
  if (options.notBefore !== undefined && at < options.notBefore) return { ...none, session_id: sid };
  const map = transcriptMap(entry);
  const state = Object.hasOwn(map, kind) ? map[kind]! : null;
  const detail: Record<string, unknown> = {};
  if (sid !== null) detail["provider_session_id"] = sid;
  if (typeof record["uuid"] === "string" && record["uuid"].length <= 64) detail["record_id"] = record["uuid"];
  const observation = makeObservation(
    {
      ...binding,
      source: "transcript",
      channel: `claude:transcript:${kind}`,
      observed_at: Math.min(at, received_at),
      received_at,
      state,
      provider_state: kind,
      ends: TURN_ENDS.has(kind) ? "turn" : null,
      detail,
    },
    options.policy ?? statusPolicyFor(entry),
  );
  return { observation, session_id: sid, problem: null };
}

/**
 * Tails one transcript file from where the last poll stopped, keeping a partial last line for the
 * next poll. Records from before `notBefore` (a resumed conversation's history) record nothing.
 */
export function createClaudeTranscriptReader(path: string, binding: { session_id: string; runtime_epoch: number }, entry: ManifestEntry, options: { sessionId?: string | null; notBefore?: number } = {}): TranscriptReader {
  let offset = 0;
  let pending = "";
  // A multi-byte character cut at a read boundary is completed by the next read, never replaced.
  let decoder = new StringDecoder("utf8");
  const policy = statusPolicyFor(entry);
  return {
    poll(now: number) {
      const observations: Observation[] = [];
      const problems: string[] = [];
      let identity: string | null = null;
      let fd: number | undefined;
      try {
        fd = openSync(path, "r");
        const size = fstatSync(fd).size;
        if (size < offset) {
          // Rewritten in place (Claude never truncates; a replaced file starts over).
          offset = 0;
          pending = "";
          decoder = new StringDecoder("utf8");
        }
        const length = Math.min(size - offset, MAX_POLL_BYTES);
        if (length > 0) {
          const bytes = Buffer.alloc(length);
          const n = readSync(fd, bytes, 0, length, offset);
          offset += n;
          const text = pending + decoder.write(bytes.subarray(0, n));
          const lines = text.split("\n");
          pending = lines.pop() ?? "";
          if (pending.length > MAX_LINE) {
            problems.push("line too long");
            pending = "";
          }
          for (const line of lines) {
            const parsed = parseClaudeTranscriptLine(line, binding, entry, now, { ...options, policy });
            if (parsed.problem !== null) problems.push(parsed.problem);
            if (parsed.session_id !== null && (!options.sessionId || parsed.session_id === options.sessionId)) identity = parsed.session_id;
            if (parsed.observation !== null) observations.push(parsed.observation);
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`read failed: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      return { observations, identity, problems };
    },
  };
}

/** The driver-neutral source: the conversation the newest hook or the launch named, in Claude's folder. */
export function claudeTranscriptSource(entry: ManifestEntry): TranscriptSource {
  return {
    watchDir(ctx: TranscriptContext) {
      const slug = claudeProjectSlug(ctx.cwd);
      return slug.length <= SLUG_MAX ? join(ctx.provider_home, "projects", slug) : join(ctx.provider_home, "projects");
    },
    locate(ctx: TranscriptContext): TranscriptLocation {
      // Until a hook names one, the conversation is the one Kairos's --session-id gave this runtime.
      const id = ctx.provider_session_id ?? claudeSessionIdFor(ctx.binding.session_id, ctx.binding.runtime_epoch);
      const path = claudeTranscriptPath(ctx.provider_home, ctx.cwd, id);
      return path === null ? { ok: false, reason: "no transcript folder for this conversation" } : { ok: true, path, provider_session_id: id };
    },
    open(path: string, ctx: TranscriptContext) {
      return createClaudeTranscriptReader(path, ctx.binding, entry, { sessionId: ctx.provider_session_id ?? claudeSessionIdFor(ctx.binding.session_id, ctx.binding.runtime_epoch), notBefore: ctx.spawned_at });
    },
  };
}
