// M10 section 13.1 (outline 4.1): transcript-side usage, P5's second capture path. Ported from
// Focus Queue's AgentTranscriptUsage (Sources/FocusQueueCore/AgentTranscriptUsage.swift).
// Reads the provider's own local transcripts read-only and never calls a model. Turns and counts
// come from providers.ts's readers, so both capture paths share one set of accounting rules; this
// file adds only the read/write split of the cache, context sizes, and local-day buckets.
// Only counts, model names, IDs, and timestamps leave a scan: prompt, message, and tool text is
// parsed past and dropped (M10 section 5 rule 3).
import { createReadStream } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { reportedInput } from "./accounting.js";
import { isUsageName } from "./event.js";
import { AntigravityUsageReader, ClaudeUsageReader, CodexUsageReader, copilotSnapshot, GeminiUsageReader, type ProviderTurn } from "./providers.js";

export const TRANSCRIPT_PROVIDERS = ["claude", "codex", "copilot", "gemini", "antigravity"] as const;
export type TranscriptProvider = (typeof TRANSCRIPT_PROVIDERS)[number];

/** Longest line parsed, in UTF-16 code units: the readers' MAX_LINE in providers.ts. */
export const TRANSCRIPT_MAX_LINE = 1 << 20;
// One UTF-16 code unit takes at most 3 UTF-8 bytes, so a longer line is over MAX_LINE unread.
const MAX_LINE_BYTES = 3 * TRANSCRIPT_MAX_LINE;
/** Claude Code's local stand-in for an API error or interrupt: zero counts, not a model turn. */
export const SYNTHETIC_MODEL = "<synthetic>";
/** Day key of a turn whose record carries no timestamp (Focus Queue's TokenUsageDay). */
export const UNKNOWN_DAY = "unknown";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Substrings a turn's line must hold; a line without one is never decoded.
const NEEDLES: Record<TranscriptProvider, Buffer[]> = {
  claude: [Buffer.from('"usage"')],
  codex: [Buffer.from('"token_count"'), Buffer.from('"turn_context"')],
  copilot: [Buffer.from('"session.usage_checkpoint"'), Buffer.from('"session.shutdown"')],
  gemini: [Buffer.from('"tokens"')],
  antigravity: [Buffer.from('"PLANNER_RESPONSE"')],
};

/** Provider-reported tokens split by how the provider processed them (FQ TokenBreakdown). */
export interface TokenBreakdown {
  uncached_input: number;
  cache_read: number;
  /** Claude cache_creation_input_tokens; Codex cache_write_input_tokens, 0 when absent. */
  cache_write: number;
  output: number;
}

export interface DayUsage extends TokenBreakdown {
  turns: number;
}

/** One model turn read from a transcript line. */
export interface TranscriptTurn {
  ts: number | null;
  model: string | null;
  /** The whole prompt the provider processed this turn: accounting.ts's reportedInput. */
  context_tokens: number;
  /** Codex's model_context_window, when the record carries it. */
  context_window: number | null;
  tokens: TokenBreakdown;
}

/** One transcript file's usage. */
export interface FileUsage {
  turns: number;
  /** Context of the first turn with a non-zero context: system prompt, tools, instruction files, launch prompt. */
  first_context_tokens: number;
  peak_context_tokens: number;
  context_window: number | null;
  first_ts: number | null;
  last_ts: number | null;
  /** Valid model names (event.ts isUsageName) in order of first use. */
  models: string[];
  totals: TokenBreakdown;
  /** Keyed by local calendar day, `YYYY-MM-DD`, or "unknown". */
  days: Record<string, DayUsage>;
  /** Lines over MAX_LINE, skipped unparsed. */
  lines_skipped: number;
  /** Present only with `keepTurns`. */
  turn_list?: TranscriptTurn[];
}

/** One provider session: its main transcript plus, for Claude and Gemini, its subagent transcripts. */
export interface TranscriptSession {
  provider: TranscriptProvider;
  /** Lowercase. Claude: the transcript's file name; Codex: the rollout name's trailing UUID; Gemini: the chat header's sessionId; Antigravity: the conversation's folder name. */
  provider_session_id: string;
  files: number;
  /** Turns of the main transcript (FQ). Subagent turns are counted apart. */
  turns: number;
  subagent_turns: number;
  /** The main transcript's first valid model name. */
  model: string | null;
  models: string[];
  /** Main transcript only, as in FQ. */
  first_context_tokens: number;
  peak_context_tokens: number;
  context_window: number | null;
  /** "reported" by Codex; "inferred" for Claude from peak context (FQ: over 200k means 1M). */
  context_window_source: "reported" | "inferred" | null;
  first_ts: number | null;
  last_ts: number | null;
  /** Main plus subagent transcripts. */
  totals: TokenBreakdown;
  days: Record<string, DayUsage>;
  /** Main transcript's turns, present only with `keepTurns`. */
  turn_list?: TranscriptTurn[];
}

const count = (v: unknown): number => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0);
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const zero = (): TokenBreakdown => ({ uncached_input: 0, cache_read: 0, cache_write: 0, output: 0 });
const addInto = (a: TokenBreakdown, b: TokenBreakdown): void => {
  a.uncached_input += b.uncached_input;
  a.cache_read += b.cache_read;
  a.cache_write += b.cache_write;
  a.output += b.output;
};

/** Second parse of a line the reader already accepted as a turn; only numbers are kept. */
function reparse(line: string): Record<string, unknown> | null {
  try {
    return obj(JSON.parse(line));
  } catch {
    return null;
  }
}

/**
 * Pure per-line parser for one transcript file, in file order. The provider's reader decides
 * what is a turn (Claude: one assistant message by ID; Codex: a new token_count total).
 */
export class TranscriptLineParser {
  readonly provider: TranscriptProvider;
  readonly #claude: ClaudeUsageReader | null;
  readonly #codex: CodexUsageReader | null;
  readonly #gemini: GeminiUsageReader | AntigravityUsageReader | null;

  constructor(provider: TranscriptProvider) {
    if (!(TRANSCRIPT_PROVIDERS as readonly string[]).includes(provider)) throw new TypeError(`no transcript reader for provider ${String(provider).slice(0, 32)}`);
    this.provider = provider;
    this.#claude = provider === "claude" ? new ClaudeUsageReader() : null;
    this.#codex = provider === "codex" ? new CodexUsageReader() : null;
    this.#gemini = provider === "gemini" ? new GeminiUsageReader() : provider === "antigravity" ? new AntigravityUsageReader() : null;
  }

  next(line: string): TranscriptTurn | null {
    if (line.length > TRANSCRIPT_MAX_LINE) return null;
    if (this.#gemini !== null) {
      const turn = this.#gemini.next(line);
      return turn === null ? null : geminiTurn(turn);
    }
    const turn = this.#claude !== null ? this.#claude.next(line) : this.#codex?.next(line) ?? null;
    if (turn === null) return null;
    return this.#claude !== null ? claudeTurn(turn, line) : codexTurn(turn, line);
  }
}

function claudeTurn(turn: ProviderTurn, line: string): TranscriptTurn | null {
  if (turn.model === SYNTHETIC_MODEL) return null;
  const usage = obj(obj(reparse(line)?.["message"])?.["usage"]);
  const tokens: TokenBreakdown = {
    uncached_input: turn.counts.actual_input_tokens ?? 0,
    cache_read: count(usage?.["cache_read_input_tokens"]),
    cache_write: count(usage?.["cache_creation_input_tokens"]),
    output: turn.counts.actual_output_tokens ?? 0,
  };
  const context = reportedInput({ provider: "claude", ...turn.counts }) ?? tokens.cache_read + tokens.cache_write;
  return { ts: turn.ts, model: turn.model, context_tokens: context, context_window: null, tokens };
}

function codexTurn(turn: ProviderTurn, line: string): TranscriptTurn {
  const info = obj(obj(reparse(line)?.["payload"])?.["info"]);
  const last = obj(info?.["last_token_usage"]);
  const input = turn.counts.actual_input_tokens ?? 0;
  // Codex counts cached tokens inside input_tokens (M10 section 4), so the uncached part is the rest.
  const cached = turn.counts.cached_input_tokens ?? 0;
  const window = count(info?.["model_context_window"]);
  return {
    ts: turn.ts,
    model: turn.model,
    context_tokens: reportedInput({ provider: "codex", ...turn.counts }) ?? 0,
    context_window: window > 0 ? window : null,
    tokens: { uncached_input: Math.max(0, input - cached), cache_read: cached, cache_write: count(last?.["cache_write_input_tokens"]), output: turn.counts.actual_output_tokens ?? 0 },
  };
}

function geminiTurn(turn: ProviderTurn): TranscriptTurn {
  // Gemini (and AntigravityUsageReader) counts cached tokens inside input, as Codex does; it reports no cache writes or context window.
  const input = turn.counts.actual_input_tokens ?? 0;
  const cached = turn.counts.cached_input_tokens ?? 0;
  return {
    ts: turn.ts,
    model: turn.model,
    context_tokens: reportedInput({ provider: "gemini", ...turn.counts }) ?? 0,
    context_window: null,
    tokens: { uncached_input: Math.max(0, input - cached), cache_read: cached, cache_write: 0, output: turn.counts.actual_output_tokens ?? 0 },
  };
}

/** `YYYY-MM-DD` of a Unix ms time on the local calendar of `timeZone` (default: the system's). */
export function dayKeyFormatter(timeZone?: string): (ts: number | null) => string {
  const format = new Intl.DateTimeFormat("en-CA", { ...(timeZone === undefined ? {} : { timeZone }), year: "numeric", month: "2-digit", day: "2-digit" });
  return (ts) => {
    if (ts === null || !Number.isFinite(ts)) return UNKNOWN_DAY;
    const parts = Object.fromEntries(format.formatToParts(ts).map((p) => [p.type, p.value]));
    return `${parts["year"]}-${parts["month"]}-${parts["day"]}`;
  };
}

export interface ParseOptions {
  /** IANA zone for day buckets; default the system zone. */
  timeZone?: string;
  /** Keep every turn in `turn_list` (benchmarks); off for reports. */
  keepTurns?: boolean;
}

/** Folds one file's lines into a FileUsage. */
export class FileUsageAccumulator {
  readonly #parser: TranscriptLineParser;
  readonly #day: (ts: number | null) => string;
  readonly #usage: FileUsage;
  readonly #provider: TranscriptProvider;

  constructor(provider: TranscriptProvider, options: ParseOptions & { dayKey?: (ts: number | null) => string } = {}) {
    this.#parser = new TranscriptLineParser(provider);
    this.#provider = provider;
    this.#day = options.dayKey ?? dayKeyFormatter(options.timeZone);
    this.#usage = {
      turns: 0,
      first_context_tokens: 0,
      peak_context_tokens: 0,
      context_window: null,
      first_ts: null,
      last_ts: null,
      models: [],
      totals: zero(),
      days: {},
      lines_skipped: 0,
      ...(options.keepTurns === true ? { turn_list: [] } : {}),
    };
  }

  line(text: string): void {
    if (text.length > TRANSCRIPT_MAX_LINE) {
      this.skipped();
      return;
    }
    if (this.#provider === "copilot") {
      const event = reparse(text);
      if (event?.["checkpoint"] === true || event?.["agentId"] !== undefined || (event?.["type"] !== "session.shutdown" && event?.["type"] !== "session.usage_checkpoint")) return;
      const snapshot = copilotSnapshot(event["data"]);
      if (snapshot === null) return;
      const u = this.#usage;
      // Snapshots include prior turns and subagents. Replace; never sum another capture path.
      u.totals = zero();
      u.models = [];
      for (const row of snapshot) {
        addInto(u.totals, { uncached_input: row.counts.actual_input_tokens! - row.cache_read - row.cache_write,
          cache_read: row.cache_read, cache_write: row.cache_write, output: row.counts.actual_output_tokens! });
        if (row.model !== null && !u.models.includes(row.model)) u.models.push(row.model);
      }
      u.days = { [UNKNOWN_DAY]: { turns: 0, ...u.totals } };
      return;
    }
    const turn = this.#parser.next(text);
    if (turn === null) return;
    const u = this.#usage;
    u.turns += 1;
    if (u.first_context_tokens === 0) u.first_context_tokens = turn.context_tokens;
    u.peak_context_tokens = Math.max(u.peak_context_tokens, turn.context_tokens);
    if (turn.context_window !== null) u.context_window = turn.context_window;
    if (turn.ts !== null) {
      u.first_ts = u.first_ts === null ? turn.ts : Math.min(u.first_ts, turn.ts);
      u.last_ts = u.last_ts === null ? turn.ts : Math.max(u.last_ts, turn.ts);
    }
    if (isUsageName(turn.model) && !u.models.includes(turn.model)) u.models.push(turn.model);
    addInto(u.totals, turn.tokens);
    const key = this.#day(turn.ts);
    const day = (u.days[key] ??= { turns: 0, ...zero() });
    day.turns += 1;
    addInto(day, turn.tokens);
    u.turn_list?.push(turn);
  }

  /** Counts a line the reader skipped for its length. */
  skipped(): void {
    this.#usage.lines_skipped += 1;
  }

  result(): FileUsage {
    return this.#usage;
  }
}

/** Pure: one file's lines in order. */
export function parseTranscriptLines(provider: TranscriptProvider, lines: Iterable<string>, options: ParseOptions = {}): FileUsage {
  const acc = new FileUsageAccumulator(provider, options);
  for (const line of lines) acc.line(line);
  return acc.result();
}

/** Combines a session's main file with its subagent files (FQ AgentTranscriptUsage.scan). */
export function summarizeSession(provider: TranscriptProvider, providerSessionId: string, main: FileUsage, subagents: readonly FileUsage[] = []): TranscriptSession {
  const totals = zero();
  const days: Record<string, DayUsage> = {};
  const models = [...main.models];
  let first = main.first_ts;
  let last = main.last_ts;
  for (const file of [main, ...subagents]) {
    addInto(totals, file.totals);
    for (const [key, d] of Object.entries(file.days)) {
      const day = (days[key] ??= { turns: 0, ...zero() });
      day.turns += d.turns;
      addInto(day, d);
    }
    for (const m of file.models) if (!models.includes(m)) models.push(m);
    if (file.first_ts !== null) first = first === null ? file.first_ts : Math.min(first, file.first_ts);
    if (file.last_ts !== null) last = last === null ? file.last_ts : Math.max(last, file.last_ts);
  }
  let window = main.context_window;
  let source: TranscriptSession["context_window_source"] = window === null ? null : "reported";
  if (window === null && provider === "claude" && main.turns > 0) {
    window = main.peak_context_tokens > 200_000 ? 1_000_000 : 200_000;
    source = "inferred";
  }
  return {
    provider,
    provider_session_id: providerSessionId.toLowerCase(),
    files: 1 + subagents.length,
    turns: main.turns,
    subagent_turns: subagents.reduce((n, f) => n + f.turns, 0),
    model: main.models[0] ?? null,
    models,
    first_context_tokens: main.first_context_tokens,
    peak_context_tokens: main.peak_context_tokens,
    context_window: window,
    context_window_source: source,
    first_ts: first,
    last_ts: last,
    totals,
    days: Object.fromEntries(Object.entries(days).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    ...(main.turn_list === undefined ? {} : { turn_list: main.turn_list }),
  };
}

// ---------------------------------------------------------------------------------------------
// Async scanners

export interface TranscriptScanOptions extends ParseOptions {
  /** Claude: the projects directory; Codex: one or more session directories; Gemini: `.gemini/tmp`. Defaults under the home directory. */
  root?: string | readonly string[];
  /** Unix ms: only sessions with a file modified at or after this time (all of the session's files are read). */
  since?: number;
  /** Only these provider session IDs (any case). */
  sessionIds?: Iterable<string>;
  signal?: AbortSignal;
  /** Reuses a file's usage while its path, size, and mtime are unchanged (KAI-127). Ignored with `keepTurns`. */
  cache?: TranscriptFileCache;
}

/**
 * Per-file scan cache keyed by path, size, mtime, and day zone, so reopening an analytics page
 * re-reads only the transcripts that changed. Holds counts only (FileUsage), never text. Bounded:
 * the least recently used entry goes first.
 */
export class TranscriptFileCache {
  readonly #entries = new Map<string, { size: number; mtimeMs: number; usage: FileUsage }>();
  readonly #max: number;
  hits = 0;
  misses = 0;

  constructor(maxEntries = 4096) {
    this.#max = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.#entries.size;
  }

  static key(provider: TranscriptProvider, timeZone: string, path: string): string {
    return `${provider}\u0000${timeZone}\u0000${path}`;
  }

  get(key: string, size: number, mtimeMs: number): FileUsage | null {
    const entry = this.#entries.get(key);
    if (entry === undefined || entry.size !== size || entry.mtimeMs !== mtimeMs) {
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.usage;
  }

  set(key: string, size: number, mtimeMs: number, usage: FileUsage): void {
    this.#entries.delete(key);
    this.#entries.set(key, { size, mtimeMs, usage });
    while (this.#entries.size > this.#max) this.#entries.delete(this.#entries.keys().next().value!);
  }

  clear(): void {
    this.#entries.clear();
  }
}

/** A scan's sessions plus provenance counts for the report that consumes it. */
export interface TranscriptScan {
  sessions: TranscriptSession[];
  files_read: number;
  /** Unreadable files and directories (a missing root is not one). */
  files_skipped: number;
  bytes_read: number;
  lines_skipped: number;
  /** With `since`: sessions found but skipped because no file changed since then (lowercase IDs). */
  unchanged_ids?: string[];
}

interface Counters {
  files_read: number;
  files_skipped: number;
  bytes_read: number;
  lines_skipped: number;
}

interface SessionFiles {
  id: string;
  main: string;
  subagents: string[];
}

const yieldTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

async function entries(dir: string, counters: Counters, missingIsSkip: boolean) {
  try {
    return (await readdir(dir, { withFileTypes: true })).sort(byName);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (missingIsSkip || (code !== "ENOENT" && code !== "ENOTDIR")) counters.files_skipped += 1;
    return [];
  }
}

/** Claude stores `<project>/<session>.jsonl` plus `<project>/<session>/subagents/*.jsonl`. */
async function claudeSessionFiles(root: string, counters: Counters, signal: AbortSignal | undefined, wanted: ReadonlySet<string> | null): Promise<SessionFiles[]> {
  const found = new Map<string, SessionFiles>();
  for (const project of await entries(root, counters, false)) {
    signal?.throwIfAborted();
    if (!project.isDirectory()) continue;
    const folder = join(root, project.name);
    for (const file of await entries(folder, counters, true)) {
      if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
      const stem = file.name.slice(0, -".jsonl".length);
      const id = stem.toLowerCase();
      // The first project holding a session wins, as in FQ.
      if (!UUID.test(stem) || found.has(id)) continue;
      // A session the scan will drop needs no subagent listing (the scan filters by ID anyway).
      if (wanted !== null && !wanted.has(id)) continue;
      const subagentDir = join(folder, stem, "subagents");
      const subagents = (await entries(subagentDir, counters, false)).filter((e) => e.isFile() && e.name.endsWith(".jsonl")).map((e) => join(subagentDir, e.name));
      found.set(id, { id, main: join(folder, file.name), subagents });
    }
  }
  return [...found.values()];
}

/** Codex names rollouts `rollout-<timestamp>-<session uuid>.jsonl` under dated folders. */
async function codexSessionFiles(roots: readonly string[], counters: Counters, signal: AbortSignal | undefined): Promise<SessionFiles[]> {
  const found = new Map<string, SessionFiles>();
  for (const root of roots) {
    const stack = [root];
    while (stack.length > 0) {
      signal?.throwIfAborted();
      const dir = stack.pop()!;
      const list = await entries(dir, counters, dir !== root);
      for (const e of [...list].reverse()) if (e.isDirectory()) stack.push(join(dir, e.name));
      for (const e of list) {
        if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
        const stem = e.name.slice(0, -".jsonl".length);
        const id = stem.slice(-36).toLowerCase();
        if (stem.length < 36 || !UUID.test(id) || found.has(id)) continue;
        found.set(id, { id, main: join(dir, e.name), subagents: [] });
      }
    }
  }
  return [...found.values()];
}

/** Native Copilot session-state/<exact UUID>/events.jsonl. No checkpoint copies or DBs. */
async function copilotSessionFiles(root: string, counters: Counters, wanted: ReadonlySet<string> | null): Promise<SessionFiles[]> {
  const ids = wanted === null ? (await entries(root, counters, false)).filter((e) => e.isDirectory() && UUID.test(e.name)).map((e) => e.name) : [...wanted].filter((id) => UUID.test(id));
  const files: SessionFiles[] = [];
  for (const id of ids) {
    const main = join(root, id, "events.jsonl");
    try { if ((await stat(main)).isFile()) files.push({ id: id.toLowerCase(), main, subagents: [] }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") counters.files_skipped += 1; }
  }
  return files;
}

/** A Gemini chat's session ID from its bounded first line, when that line heads a main conversation. */
async function geminiHeaderId(path: string, counters: Counters): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(65_536);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const end = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (end === -1) return null;
    const header = obj(JSON.parse(buffer.subarray(0, end).toString("utf8")));
    const id = header?.["sessionId"];
    return typeof id === "string" && UUID.test(id) && (header!["kind"] === undefined || header!["kind"] === "main") ? id.toLowerCase() : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && code !== "ENOENT") counters.files_skipped += 1;
    return null;
  } finally {
    await handle?.close();
  }
}

/**
 * Gemini 0.73 keeps `<project>/chats/session-<UTC minute>-<first 8 of the ID>.jsonl`, whose first line
 * names the whole session ID, plus each subagent's `chats/<session ID>/<agent ID>.jsonl`. Legacy `.json`
 * chats are skipped: resuming one writes a `.jsonl` copy beside it, so reading both would count it twice.
 */
async function geminiSessionFiles(root: string, counters: Counters, signal: AbortSignal | undefined, wanted: ReadonlySet<string> | null): Promise<SessionFiles[]> {
  const found = new Map<string, SessionFiles>();
  const prefixes = wanted === null ? null : new Set([...wanted].map((id) => id.slice(0, 8)));
  for (const project of await entries(root, counters, false)) {
    signal?.throwIfAborted();
    if (!project.isDirectory()) continue;
    const chats = join(root, project.name, "chats");
    for (const file of await entries(chats, counters, false)) {
      if (!file.isFile() || !/^session-.*-[0-9a-f]{8}\.jsonl$/i.test(file.name)) continue;
      if (prefixes !== null && !prefixes.has(file.name.slice(-14, -6).toLowerCase())) continue;
      const id = await geminiHeaderId(join(chats, file.name), counters);
      // The first chat holding a session wins, as for Claude.
      if (id === null || found.has(id) || (wanted !== null && !wanted.has(id))) continue;
      const subagentDir = join(chats, id);
      const subagents = (await entries(subagentDir, counters, false)).filter((e) => e.isFile() && e.name.endsWith(".jsonl")).map((e) => join(subagentDir, e.name));
      found.set(id, { id, main: join(chats, file.name), subagents });
    }
  }
  return [...found.values()];
}

/** Antigravity keeps each conversation in `<root>/<conversation id>/.system_generated/logs/transcript.jsonl`; a subagent's is a conversation of its own. */
async function antigravitySessionFiles(root: string, counters: Counters, wanted: ReadonlySet<string> | null): Promise<SessionFiles[]> {
  const ids = wanted ?? new Set((await entries(root, counters, false)).filter((e) => e.isDirectory()).map((e) => e.name));
  const files: SessionFiles[] = [];
  for (const id of ids) {
    if (!UUID.test(id)) continue;
    const main = join(root, id, ".system_generated", "logs", "transcript.jsonl");
    try { if ((await stat(main)).isFile()) files.push({ id: id.toLowerCase(), main, subagents: [] }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") counters.files_skipped += 1; }
  }
  return files;
}

/** Streams a file line by line; lines without a needle are never decoded. Returns the bytes read. */
async function forEachLine(path: string, needles: readonly Buffer[], signal: AbortSignal | undefined, onLine: (line: string) => void, onSkip: () => void): Promise<number> {
  const stream = createReadStream(path, { highWaterMark: 1 << 18, ...(signal === undefined ? {} : { signal }) });
  let parts: Buffer[] = [];
  let length = 0;
  let oversized = false;
  let bytes = 0;
  const emit = (): void => {
    if (oversized) onSkip();
    else if (length > 0) {
      const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts, length);
      if (needles.some((n) => line.includes(n))) {
        const text = line.toString("utf8");
        if (text.length > TRANSCRIPT_MAX_LINE) onSkip();
        else onLine(text);
      }
    }
    parts = [];
    length = 0;
    oversized = false;
  };
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      if (!oversized) {
        if (length + (end - start) > MAX_LINE_BYTES) {
          oversized = true;
          parts = [];
          length = 0;
        } else if (end > start) {
          // A line's tail carried into the next chunk is copied, so it never aliases a reused buffer.
          parts.push(newline === -1 ? Buffer.from(chunk.subarray(start, end)) : chunk.subarray(start, end));
          length += end - start;
        }
      }
      if (newline === -1) break;
      emit();
      start = newline + 1;
    }
  }
  emit();
  return bytes;
}

interface FileStat {
  path: string;
  size: number;
  mtimeMs: number;
}

async function readFile(
  file: FileStat | string,
  provider: TranscriptProvider,
  options: TranscriptScanOptions,
  dayKey: (ts: number | null) => string,
  counters: Counters,
  zone: string,
): Promise<FileUsage | null> {
  const path = typeof file === "string" ? file : file.path;
  const cache = options.keepTurns === true || typeof file === "string" ? undefined : options.cache;
  const key = cache === undefined ? "" : TranscriptFileCache.key(provider, zone, path);
  if (cache !== undefined) {
    const hit = cache.get(key, (file as FileStat).size, (file as FileStat).mtimeMs);
    if (hit !== null) {
      counters.files_read += 1;
      counters.lines_skipped += hit.lines_skipped;
      return hit;
    }
  }
  const acc = new FileUsageAccumulator(provider, { ...options, dayKey });
  try {
    const bytes = await forEachLine(path, NEEDLES[provider], options.signal, (line) => acc.line(line), () => acc.skipped());
    counters.files_read += 1;
    counters.bytes_read += bytes;
    const usage = acc.result();
    counters.lines_skipped += usage.lines_skipped;
    // Keyed by the stat taken before the read: a file that grew meanwhile misses next time.
    if (cache !== undefined) cache.set(key, (file as FileStat).size, (file as FileStat).mtimeMs, usage);
    return usage;
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    counters.files_skipped += 1;
    return null;
  }
}

/** Stats every file once; an unstatable file keeps its bare path and is counted when the scan reads it. */
async function statAll(paths: readonly string[]): Promise<{ files: (FileStat | string)[]; newest: number }> {
  let newest = Number.NEGATIVE_INFINITY;
  const files: (FileStat | string)[] = [];
  for (const p of paths) {
    try {
      const s = await stat(p);
      newest = Math.max(newest, s.mtimeMs);
      files.push({ path: p, size: s.size, mtimeMs: s.mtimeMs });
    } catch {
      files.push(p);
    }
  }
  return { files, newest };
}

async function scan(provider: TranscriptProvider, list: (counters: Counters, wanted: ReadonlySet<string> | null) => Promise<SessionFiles[]>, options: TranscriptScanOptions): Promise<TranscriptScan> {
  const { signal } = options;
  signal?.throwIfAborted();
  const dayKey = dayKeyFormatter(options.timeZone);
  const zone = options.timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const wanted = options.sessionIds === undefined ? null : new Set([...options.sessionIds].map((id) => id.toLowerCase()));
  const counters: Counters = { files_read: 0, files_skipped: 0, bytes_read: 0, lines_skipped: 0 };
  const sessions: TranscriptSession[] = [];
  const unchanged: string[] = [];
  for (const files of await list(counters, wanted)) {
    if (wanted !== null && !wanted.has(files.id)) continue;
    const { files: stats, newest } = await statAll([files.main, ...files.subagents]);
    if (options.since !== undefined && newest < options.since) {
      unchanged.push(files.id);
      continue;
    }
    await yieldTurn();
    signal?.throwIfAborted();
    const main = await readFile(stats[0]!, provider, options, dayKey, counters, zone);
    if (main === null || (provider === "copilot" && Object.keys(main.days).length === 0)) continue;
    const subagents: FileUsage[] = [];
    for (const file of stats.slice(1)) {
      await yieldTurn();
      signal?.throwIfAborted();
      const usage = await readFile(file, provider, { ...options, keepTurns: false }, dayKey, counters, zone);
      if (usage !== null) subagents.push(usage);
    }
    sessions.push(summarizeSession(provider, files.id, main, subagents));
  }
  sessions.sort((a, b) => (a.provider_session_id < b.provider_session_id ? -1 : a.provider_session_id > b.provider_session_id ? 1 : 0));
  return { sessions, ...counters, ...(options.since === undefined ? {} : { unchanged_ids: unchanged.sort() }) };
}

const roots = (root: TranscriptScanOptions["root"], fallback: readonly string[]): readonly string[] => (root === undefined ? fallback : typeof root === "string" ? [root] : root);

/** Claude Code transcripts under `~/.claude/projects` (or `root`). */
export function scanClaudeTranscripts(options: TranscriptScanOptions = {}): Promise<TranscriptScan> {
  const dirs = roots(options.root, [join(homedir(), ".claude", "projects")]);
  return scan("claude", async (counters, wanted) => (await Promise.all(dirs.map((d) => claudeSessionFiles(d, counters, options.signal, wanted)))).flat(), options);
}

/** Codex rollouts under `~/.codex/sessions` and `~/.codex/archived_sessions` (or `root`). */
export function scanCodexSessions(options: TranscriptScanOptions = {}): Promise<TranscriptScan> {
  const dirs = roots(options.root, [join(homedir(), ".codex", "sessions"), join(homedir(), ".codex", "archived_sessions")]);
  return scan("codex", (counters) => codexSessionFiles(dirs, counters, options.signal), options);
}

/** Copilot durable cumulative snapshots. Per-call assistant.usage is ephemeral in 1.0.121. */
export function scanCopilotSessions(options: TranscriptScanOptions = {}): Promise<TranscriptScan> {
  const dirs = roots(options.root, [join(process.env["COPILOT_HOME"] ?? join(homedir(), ".copilot"), "session-state")]);
  return scan("copilot", async (counters, wanted) => (await Promise.all(dirs.map((d) => copilotSessionFiles(d, counters, wanted)))).flat(), options);
}

/** Antigravity CLI conversations under `~/.gemini/antigravity-cli/brain` (or `root`). */
export function scanAntigravitySessions(options: TranscriptScanOptions = {}): Promise<TranscriptScan> {
  const dirs = roots(options.root, [join(homedir(), ".gemini", "antigravity-cli", "brain")]);
  return scan("antigravity", async (counters, wanted) => (await Promise.all(dirs.map((d) => antigravitySessionFiles(d, counters, wanted)))).flat(), options);
}

/** Gemini CLI chats under `$GEMINI_CLI_HOME/.gemini/tmp` (default the home folder; or `root`). */
export function scanGeminiSessions(options: TranscriptScanOptions = {}): Promise<TranscriptScan> {
  const home = process.env["GEMINI_CLI_HOME"];
  // As the launch binding, which refuses a relative GEMINI_CLI_HOME.
  const dirs = roots(options.root, [join(home !== undefined && isAbsolute(home) ? home : homedir(), ".gemini", "tmp")]);
  return scan("gemini", async (counters, wanted) => (await Promise.all(dirs.map((d) => geminiSessionFiles(d, counters, options.signal, wanted)))).flat(), options);
}

// ---------------------------------------------------------------------------------------------
// Reconciliation with the event side (P5: "two capture paths reconcile by provider session ID")

/** One provider session's event-side totals, as EVENT_SESSION_TOTALS_SQL returns them. */
export interface EventSessionTotals {
  provider: string;
  provider_session_id: string;
  /** Latest-revision usage events of the session's runs, estimates included. */
  events: number;
  /** Of those, events carrying any provider-reported count. */
  reported_events: number;
  /** Sums of the raw columns; null when no event reported the column. */
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  first_ts: number | null;
  last_ts: number | null;
}

/**
 * Event-side totals per provider session, over each session's whole life, for every session with
 * a latest-revision event in [from, to). Parameters: from, to (Unix ms).
 *
 * Join: usage_events.run_id holds a runtime_id. A runtime maps to its agent through the session's
 * current generation (sessions.runtime_id) or, for a resumed-away generation, the runtime.started
 * event's payload (as domain trace.ts does). The agent row carries provider and
 * provider_session_id (unique per provider). Events with no run or an unknown run do not join.
 */
export const EVENT_SESSION_TOTALS_SQL = `
  WITH run_agents AS (
    SELECT runtime_id AS run_id, agent_id FROM sessions
    UNION
    SELECT json_extract(payload_json, '$.runtime_id'), json_extract(payload_json, '$.agent_id')
    FROM events WHERE type = 'runtime.started'
  ),
  latest AS (
    SELECT u.* FROM usage_events u
    WHERE u.run_id IS NOT NULL AND u.revision = (SELECT max(v.revision) FROM usage_events v WHERE v.id = u.id)
  )
  SELECT a.provider AS provider, lower(a.provider_session_id) AS provider_session_id,
    count(DISTINCT l.id) AS events,
    count(DISTINCT CASE WHEN l.actual_input_tokens IS NOT NULL OR l.actual_output_tokens IS NOT NULL
      OR l.actual_total_tokens IS NOT NULL OR l.cached_input_tokens IS NOT NULL THEN l.id END) AS reported_events,
    sum(l.actual_input_tokens) AS input_tokens,
    sum(l.cached_input_tokens) AS cached_input_tokens,
    sum(l.actual_output_tokens) AS output_tokens,
    min(l.ts) AS first_ts, max(l.ts) AS last_ts
  FROM latest l
  JOIN (SELECT DISTINCT run_id, agent_id FROM run_agents) ra ON ra.run_id = l.run_id
  JOIN agents a ON a.id = ra.agent_id
  WHERE a.provider_session_id IS NOT NULL
  GROUP BY a.provider, lower(a.provider_session_id)
  HAVING max(l.ts) >= ? AND min(l.ts) < ?
  ORDER BY a.provider, lower(a.provider_session_id)`;

export type ReconcileKind = "transcript_only" | "event_only" | "estimates_only" | "totals_differ";

export interface ReconcileIssue {
  kind: ReconcileKind;
  provider: string;
  provider_session_id: string;
  /** Whole input (uncached + cache read + cache write) and output from the transcript. */
  transcript: { input: number; output: number } | null;
  /** reportedInput over the summed event columns, and summed output. */
  event: { input: number | null; output: number | null } | null;
}

export interface Reconciliation {
  /** Sessions present on both sides with provider counts. */
  compared: number;
  /** Compared sessions within tolerance. */
  matched: number;
  issues: ReconcileIssue[];
  /** Count-and-ID warnings for a report's data_quality notes. Never any text. */
  data_quality: string[];
}

export interface ReconcileOptions {
  /** Relative difference allowed on input and on output; default 0.01. */
  tolerance?: number;
  /** A transcript session outside [from, to) by its turn times is not expected on the event side. */
  from?: number;
  to?: number;
}

export const RECONCILE_TOLERANCE = 0.01;

const transcriptInput = (t: TokenBreakdown): number => t.uncached_input + t.cache_read + t.cache_write;
const differs = (a: number, b: number | null, tolerance: number): boolean => b !== null && Math.abs(a - b) > tolerance * Math.max(a, b);

function examples(issues: readonly ReconcileIssue[]): string {
  const byProvider = new Map<string, number>();
  for (const i of issues) byProvider.set(i.provider, (byProvider.get(i.provider) ?? 0) + 1);
  const split = [...byProvider.entries()].sort().map(([p, n]) => `${p} ${n}`).join(", ");
  const ids = issues.slice(0, 3).map((i) => i.provider_session_id).join(", ");
  return `(${split}; e.g. ${ids}${issues.length > 3 ? ", ..." : ""})`;
}

/** Compares transcript-side sessions with event-side totals by (provider, provider session ID). */
export function reconcileTranscriptUsage(sessions: readonly TranscriptSession[], eventSide: readonly EventSessionTotals[], options: ReconcileOptions = {}): Reconciliation {
  const tolerance = options.tolerance ?? RECONCILE_TOLERANCE;
  const key = (provider: string, id: string): string => `${provider}\u0000${id.toLowerCase()}`;
  const events = new Map(eventSide.map((e) => [key(e.provider, e.provider_session_id), e]));
  const issues: ReconcileIssue[] = [];
  let compared = 0;
  let matched = 0;
  const seen = new Set<string>();
  const inWindow = (s: TranscriptSession): boolean =>
    (options.from === undefined || s.last_ts === null || s.last_ts >= options.from) && (options.to === undefined || s.first_ts === null || s.first_ts < options.to);
  for (const s of sessions) {
    const k = key(s.provider, s.provider_session_id);
    seen.add(k);
    const e = events.get(k);
    const transcript = { input: transcriptInput(s.totals), output: s.totals.output };
    if (e === undefined) {
      if (inWindow(s)) issues.push({ kind: "transcript_only", provider: s.provider, provider_session_id: s.provider_session_id, transcript, event: null });
      continue;
    }
    if (e.reported_events === 0) {
      issues.push({ kind: "estimates_only", provider: s.provider, provider_session_id: s.provider_session_id, transcript, event: { input: null, output: null } });
      continue;
    }
    const event = {
      input: reportedInput({ provider: e.provider, actual_input_tokens: e.input_tokens, actual_output_tokens: e.output_tokens, actual_total_tokens: null, cached_input_tokens: e.cached_input_tokens }),
      output: e.output_tokens,
    };
    compared += 1;
    if (differs(transcript.input, event.input, tolerance) || differs(transcript.output, event.output, tolerance)) {
      issues.push({ kind: "totals_differ", provider: s.provider, provider_session_id: s.provider_session_id, transcript, event });
    } else matched += 1;
  }
  let unscanned = 0;
  for (const e of eventSide) {
    const k = key(e.provider, e.provider_session_id);
    if (seen.has(k)) continue;
    if (!(TRANSCRIPT_PROVIDERS as readonly string[]).includes(e.provider)) {
      unscanned += 1;
      continue;
    }
    issues.push({ kind: "event_only", provider: e.provider, provider_session_id: e.provider_session_id.toLowerCase(), transcript: null, event: null });
  }
  const of = (kind: ReconcileKind) => issues.filter((i) => i.kind === kind);
  const notes: string[] = [];
  const transcriptOnly = of("transcript_only");
  const eventOnly = of("event_only");
  const estimatesOnly = of("estimates_only");
  const differ = of("totals_differ");
  if (transcriptOnly.length > 0) notes.push(`${transcriptOnly.length} transcript sessions have no usage events ${examples(transcriptOnly)}`);
  if (eventOnly.length > 0) notes.push(`${eventOnly.length} sessions in usage events have no local transcript ${examples(eventOnly)}`);
  if (estimatesOnly.length > 0) notes.push(`${estimatesOnly.length} sessions in usage events carry only chars/4 estimates while their transcripts hold provider counts ${examples(estimatesOnly)}`);
  if (differ.length > 0) notes.push(`${differ.length} of ${compared} sessions differ from their transcripts by more than ${tolerance * 100}% in input or output tokens ${examples(differ)}`);
  if (unscanned > 0) notes.push(`${unscanned} sessions in usage events are for providers whose transcripts are not scanned`);
  if (sessions.some((s) => s.provider === "copilot")) notes.push("Copilot totals use cumulative snapshots including subagents; conversation turns, context sizes and daily attribution are unavailable");
  if (notes.length > 0) notes.push("transcript totals include Claude and Gemini subagent transcripts; turns and context sizes are the main transcript's");
  return { compared, matched, issues, data_quality: notes };
}
