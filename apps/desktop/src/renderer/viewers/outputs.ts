// KAI-156 lane D: the task outputs view's model. Agents write deliverables (the ECC PR bot's
// REPORT.md, ledgers, CSVs) to `<support>/tasks/<KEY>/outputs/`; the desktop's Evidence tab leads
// with them and the phone's Plans screen has an Outputs segment. kairosd lists, reads, reveals and
// opens them through file.outputs.* (confined to outputs/). This file is pure: row order, what a
// click does, the time label, and the poller that keeps a visible list current.
import type { OutputEntry, OutputsListing } from "../api/files.js";
import { realTimers, type Timers } from "../workbench/layout.js";

/** The folder's name under the task folder (kairosd OUTPUTS_DIR). */
export const OUTPUTS_DIR = "outputs";
/** A visible list re-lists this often; the next poll is armed only after the previous one settles. */
export const OUTPUTS_POLL_MS = 3_000;

/** Newest first, path as the tie-break (kairosd's order; repeated so a test bridge or an older answer sorts the same). */
export function outputRows(entries: readonly OutputEntry[]): OutputEntry[] {
  return [...entries].sort((a, b) => b.mtime_ms - a.mtime_ms || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const ext = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

const MARKDOWN = new Set(["md", "markdown", "mdown"]);
/**
 * kairosd's OPENABLE_EXTENSIONS (services/kairosd/src/files-api/outputs.ts): the types it opens in
 * their default app. Anything else is revealed in Finder instead, so the click never fails.
 */
export const OPENABLE = new Set([
  "md", "markdown", "txt", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "xml", "diff", "patch",
  "pdf", "rtf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key", "odt", "ods", "odp",
  "png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff", "bmp",
  "mp4", "mov", "m4v", "mp3", "m4a", "wav",
]);

export const isMarkdown = (path: string): boolean => MARKDOWN.has(ext(path.split("/").at(-1) ?? ""));

/**
 * What a click on a row does: Markdown renders in the app's document panel, document and media
 * types open in their default app, everything else (scripts, apps, unknown types) is revealed in
 * Finder. On the phone only Markdown opens (read-only); the rest say to open them on the Mac.
 */
export type OutputClick = "document" | "open" | "reveal";
export function outputClick(path: string): OutputClick {
  if (isMarkdown(path)) return "document";
  return OPENABLE.has(ext(path.split("/").at(-1) ?? "")) ? "open" : "reveal";
}

/** The folder part of an output's path ("" at the top level), shown dimmed before its name. */
export function outputFolder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash + 1);
}

const pad = (n: number): string => String(n).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A short local modified time: "Today 14:05", "Yesterday 09:12", "Dec 3, 14:05" this year, and
 * "Dec 3, 2025" before it. Fixed English month names, so tests and screenshots do not depend on locale.
 */
export function formatModified(mtimeMs: number, now: number = Date.now()): string {
  const at = new Date(mtimeMs);
  const today = new Date(now);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  if (mtimeMs >= startOfToday && mtimeMs < startOfToday + 86_400_000) return `Today ${time}`;
  const startOfYesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime();
  if (mtimeMs >= startOfYesterday && mtimeMs < startOfToday) return `Yesterday ${time}`;
  const day = `${MONTHS[at.getMonth()]} ${at.getDate()}`;
  return at.getFullYear() === today.getFullYear() ? `${day}, ${time}` : `${day}, ${at.getFullYear()}`;
}

/** The full local time for a row's tooltip: 2026-12-06 17:40:05. */
export function fullModified(mtimeMs: number): string {
  const at = new Date(mtimeMs);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/** Equal listings have equal signatures, so a poll that finds nothing new does not re-render. */
export function listingSignature(listing: OutputsListing): string {
  return `${listing.exists ? 1 : 0}|${listing.truncated ? 1 : 0}|${listing.entries.map((e) => `${e.path}\u0000${e.size}\u0000${e.mtime_ms}`).join("\u0001")}`;
}

/**
 * Re-lists while visible: one request at a time, the next armed OUTPUTS_POLL_MS after the previous
 * settles, nothing while hidden. `onListing` gets only listings that differ from the last one;
 * `onError` gets a failed poll (the poll still re-arms, so a restarted kairosd recovers the list).
 */
export class OutputsPoller {
  private visible = false;
  private handle: unknown = null;
  private inFlight = false;
  private disposed = false;
  private last: string | null = null;
  private readonly list: () => Promise<OutputsListing>;
  private readonly onListing: (listing: OutputsListing) => void;
  private readonly onError: (error: unknown) => void;
  private readonly timers: Timers;
  private readonly intervalMs: number;

  constructor(opts: { list: () => Promise<OutputsListing>; onListing: (listing: OutputsListing) => void; onError: (error: unknown) => void; timers?: Timers; intervalMs?: number }) {
    this.list = opts.list;
    this.onListing = opts.onListing;
    this.onError = opts.onError;
    this.timers = opts.timers ?? realTimers;
    this.intervalMs = opts.intervalMs ?? OUTPUTS_POLL_MS;
  }

  /** Visible: list now (unless a request is out) and keep polling. Hidden: stop. */
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (!visible) this.disarm();
    else void this.tick();
  }

  /** The Refresh button: list now; a poll already out answers instead. */
  refresh(): void {
    this.disarm();
    void this.tick();
  }

  dispose(): void {
    this.disposed = true;
    this.disarm();
  }

  private disarm(): void {
    if (this.handle !== null) this.timers.clearTimeout(this.handle);
    this.handle = null;
  }

  private arm(): void {
    if (this.disposed || !this.visible || this.handle !== null || this.inFlight) return;
    this.handle = this.timers.setTimeout(() => { this.handle = null; void this.tick(); }, this.intervalMs);
  }

  private async tick(): Promise<void> {
    if (this.disposed || this.inFlight) return;
    this.inFlight = true;
    try {
      const listing = await this.list();
      if (this.disposed) return;
      const signature = listingSignature(listing);
      if (signature !== this.last) {
        this.last = signature;
        this.onListing(listing);
      }
    } catch (error) {
      if (this.disposed) return;
      this.last = null; // The next good answer renders even if it equals the one before the failure.
      this.onError(error);
    } finally {
      this.inFlight = false;
    }
    this.arm();
  }
}
