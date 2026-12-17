// KAI-174: files the user dropped onto the window, for Review's and Prototype's views. kairosd never
// reads them (its roots stay confined); the Rust shell serves only dropped paths
// (src-tauri/src/drops.rs: dropped_file_stat, dropped_file_read with raw bytes, dropped_file_write). This module gives
// them the shapes file.read, file.read_bytes and file.stat answer, so DocumentPanel, the image and
// PDF views and the editor work on a `{ kind: "dropped" }` root unchanged. The content
// rules follow kairosd's files-api/content.ts: the same tiers, binary sniff, BOM, line endings,
// long lines, character-aligned text windows and media types. The disk revision is the file's
// size and mtime (the shell does not hash); the shell checks both again right before it saves.
import type { DroppedStat, FileDropHost } from "../bridge.js";
import type { FileBytes, FileRead, FileSaved, FileStat } from "./files.js";

const MiB = 1024 * 1024;
/** kairosd's tiers (content.ts). */
export const FULL_MAX_BYTES = 2 * MiB;
export const PLAIN_MAX_BYTES = 16 * MiB;
const LONG_LINE_CHARS = 10_000;
const BINARY_SNIFF_BYTES = 8_000;
/** One text window, as file.read's READ_WINDOW_MAX. */
export const DROPPED_WINDOW_MAX = 196_608;
/** The shell's cap on one dropped_file_read (drops.rs READ_MAX). */
export const DROPPED_READ_MAX = 4 * MiB;
/** The largest file the byte views load, as file.read_bytes (BYTES_FILE_MAX). */
export const DROPPED_BYTES_MAX = 25 * MiB;

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossy = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });

export function droppedRevision(stat: Pick<DroppedStat, "size" | "mtime_ms">): string {
  return `dropped:${stat.size ?? 0}:${Math.round(stat.mtime_ms ?? 0)}`;
}

/** The dropped path's facts in file.stat's shape. */
export async function statDropped(drops: FileDropHost, path: string): Promise<FileStat> {
  const stat = await drops.stat(path);
  if (!stat.exists) return { path, exists: false, kind: null, disk_revision: null, size: null, mtime_ms: null };
  return { path, exists: true, kind: stat.kind === "dir" ? "dir" : "file", disk_revision: stat.kind === "file" ? droppedRevision(stat) : null, size: stat.size, mtime_ms: stat.mtime_ms };
}

async function fileStat(drops: FileDropHost, path: string): Promise<DroppedStat & { size: number }> {
  const stat = await drops.stat(path);
  if (!stat.exists) throw fail("E_NOT_FOUND", `${path} does not exist any more`);
  if (stat.kind !== "file" || stat.size === null) throw fail("E_INVALID_ARGUMENT", `${path} is not a regular file`);
  return stat as DroppedStat & { size: number };
}

/** `length` bytes from `offset` (fewer at the end), in shell-sized reads. */
export async function readRange(drops: FileDropHost, path: string, offset: number, length: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let at = offset;
  let left = length;
  while (left > 0) {
    const chunk = await drops.read(path, at, Math.min(left, DROPPED_READ_MAX));
    if (chunk.length === 0) break;
    parts.push(chunk);
    at += chunk.length;
    left -= chunk.length;
  }
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let filled = 0;
  for (const part of parts) { out.set(part, filled); filled += part.length; }
  return out;
}

export function isBinary(head: Uint8Array): boolean {
  return head.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

function hasBom(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

function isUtf8(bytes: Uint8Array): boolean {
  try { strict.decode(bytes); return true; } catch { return false; }
}

export function eolOf(text: string): FileRead["eol"] {
  const crlf = text.includes("\r\n");
  const bare = /(?:^|[^\r])\n/.test(text);
  if (!crlf && !bare) return "none";
  if (crlf && bare) return "mixed";
  return crlf ? "crlf" : "lf";
}

function hasLongLines(text: string): boolean {
  let start = 0;
  for (;;) {
    const end = text.indexOf("\n", start);
    const stop = end === -1 ? text.length : end;
    // Characters, not UTF-16 units, as kairosd counts code points: only long lines are counted exactly.
    if (stop - start > LONG_LINE_CHARS && [...text.slice(start, stop).replace(/\r$/, "")].length > LONG_LINE_CHARS) return true;
    if (end === -1) return false;
    start = end + 1;
  }
}

const continuation = (b: number | undefined) => b !== undefined && (b & 0xc0) === 0x80;

/**
 * The text of `bytes` (which start at file byte `base`) from file byte `offset` for up to `length`
 * bytes, both ends moved to character boundaries, and a leading BOM left out of the text but
 * inside the window; content.ts windowText for valid UTF-8 (other encodings decode lossily).
 */
export function windowText(bytes: Uint8Array, base: number, offset: number, length: number, utf8: boolean, eof: boolean): { text: string; offset: number; length: number } {
  let start = Math.min(Math.max(offset - base, 0), bytes.length);
  if (utf8) while (start < bytes.length && continuation(bytes[start])) start += 1;
  let end = Math.min(start + length, bytes.length);
  if (utf8 && (end < bytes.length || !eof)) {
    let lead = end;
    if (end === bytes.length) {
      // The slice may cut the character at its end: drop it unless it is complete.
      lead = end - 1;
      while (lead > start && end - lead < 4 && continuation(bytes[lead])) lead -= 1;
      const first = bytes[lead] ?? 0;
      const size = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
      end = lead + size > end ? lead : end;
    } else {
      while (lead > start && continuation(bytes[lead])) lead -= 1;
      end = lead;
    }
  }
  const bomHere = base + start === 0 && hasBom(bytes);
  if (bomHere && end < 3) end = Math.min(3, bytes.length);
  if (end <= start && start < bytes.length) {
    end = start + 1;
    if (utf8) while (end < bytes.length && continuation(bytes[end])) end += 1;
  }
  const textStart = bomHere ? 3 : start;
  const text = (utf8 ? strict : lossy).decode(bytes.subarray(Math.min(textStart, end), end));
  return { text, offset: base + start, length: end - start };
}

type Analysis = { key: string; bytes: Uint8Array; binary: boolean; utf8: boolean; encoding: FileRead["encoding"]; eol: FileRead["eol"]; longLines: boolean };
/** The last few whole files read for text (at most 16 MiB each), so paging one reads it once. */
const analyses: Analysis[] = [];
const ANALYSES_MAX = 3;

function analyze(key: string, bytes: Uint8Array): Analysis {
  const binary = isBinary(bytes);
  const utf8 = !binary && isUtf8(bytes);
  const text = binary ? "" : (utf8 ? strict : lossy).decode(bytes);
  return {
    key, bytes, binary, utf8,
    encoding: binary || !utf8 ? "other" : hasBom(bytes) ? "utf-8-bom" : "utf-8",
    eol: binary ? "none" : eolOf(text), longLines: binary ? false : hasLongLines(text),
  };
}

/** Test seam. */
export function clearDroppedCache(): void {
  analyses.length = 0;
}

/** file.read on a dropped path: one character-aligned text window and the whole file's facts. */
export async function readDroppedText(drops: FileDropHost, path: string, window?: { offset: number; length: number }): Promise<FileRead> {
  const stat = await fileStat(drops, path);
  const size = stat.size;
  const revision = droppedRevision(stat);
  const offset = Math.max(0, window?.offset ?? 0);
  const length = Math.max(1, Math.min(window?.length ?? DROPPED_WINDOW_MAX, DROPPED_WINDOW_MAX));
  const base = { path, bytes: size, disk_revision: revision, mtime_ms: stat.mtime_ms ?? 0 };
  const binaryRead = (tier: FileRead["tier"]): FileRead => ({ ...base, tier, encoding: "other", eol: "none", text: null, truncated: false, long_lines: false, offset: 0, length: 0 });
  const fields = (w: { text: string; offset: number; length: number }) => ({ text: w.text, offset: w.offset, length: w.length, truncated: !(w.offset === 0 && w.length >= size) });
  if (size <= PLAIN_MAX_BYTES) {
    let facts = analyses.find((a) => a.key === `${path}\u0000${revision}`);
    if (facts === undefined) {
      facts = analyze(`${path}\u0000${revision}`, await readRange(drops, path, 0, size));
      analyses.push(facts);
      while (analyses.length > ANALYSES_MAX) analyses.shift();
    }
    if (facts.binary) return binaryRead("binary");
    const w = windowText(facts.bytes, 0, offset, length, facts.utf8, true);
    return { ...base, tier: size <= FULL_MAX_BYTES ? "full" : "plain", encoding: facts.encoding, eol: facts.eol, long_lines: facts.longLines, ...fields(w) };
  }
  // Viewer tier: sniff the head, read only the window (3 bytes before, 4 after, to align).
  const head = await readRange(drops, path, 0, BINARY_SNIFF_BYTES);
  if (isBinary(head)) return binaryRead("binary");
  const start = Math.max(0, Math.min(offset, size) - 3);
  const range = await readRange(drops, path, start, Math.min(offset, size) - start + length + 4);
  const eof = start + range.length >= size;
  let w: { text: string; offset: number; length: number };
  let encoding: FileRead["encoding"];
  try {
    w = windowText(range, start, offset, length, true, eof);
    encoding = hasBom(head) ? "utf-8-bom" : "utf-8";
  } catch {
    w = windowText(range, start, offset, length, false, eof);
    encoding = "other";
  }
  return { ...base, tier: "viewer", encoding, eol: eolOf(w.text), long_lines: hasLongLines(w.text), ...fields(w) };
}

/**
 * file.save on a dropped path: writes the file in place, with the byte order mark and CRLF line
 * endings it had. `expectedRevision` is the one the text was read at (null: the file is gone and is
 * written anew); anything else on disk rejects with E_REVISION_CONFLICT and the revision there.
 */
export async function saveDropped(drops: FileDropHost, path: string, text: string, expectedRevision: string | null): Promise<FileSaved> {
  const conflict = (now: DroppedStat) => Object.assign(fail("E_REVISION_CONFLICT", `${path} changed on disk`), { details: { disk_revision: now.exists ? droppedRevision(now) : null } });
  const now = await drops.stat(path);
  if ((now.exists ? droppedRevision(now) : null) !== expectedRevision) throw conflict(now);
  let body = text;
  if (now.exists) {
    const facts = await readDroppedText(drops, path, { offset: 0, length: 1 });
    if (facts.disk_revision !== expectedRevision) throw conflict(await drops.stat(path));
    if (facts.eol === "crlf") body = body.replace(/\r?\n/g, "\r\n");
    if (facts.encoding === "utf-8-bom") body = `\ufeff${body}`;
  }
  try {
    const saved = await drops.write(path, body, now.exists ? { size: now.size ?? 0, mtime_ms: now.mtime_ms ?? 0 } : null);
    return { path, disk_revision: droppedRevision(saved), bytes: saved.size ?? 0 };
  } catch (error) {
    if ((error as { code?: unknown }).code === "E_REVISION_CONFLICT") throw conflict(await drops.stat(path));
    throw error;
  }
}

const MEDIA_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  svg: "image/svg+xml", pdf: "application/pdf",
};

function sniffMedia(head: Uint8Array): string | null {
  const starts = (sig: readonly number[], at = 0) => head.length >= at + sig.length && sig.every((b, i) => head[at + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  const pdf = [0x25, 0x50, 0x44, 0x46, 0x2d];
  for (let at = 0; at + pdf.length <= Math.min(head.length, 1024); at += 1) if (starts(pdf, at)) return "application/pdf";
  return null;
}

/** content.ts mediaTypeOf: images and PDF by extension when their magic bytes agree; SVG by extension. */
export function mediaTypeOf(path: string, head: Uint8Array): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const claimed = dot <= 0 ? undefined : MEDIA_BY_EXTENSION[name.slice(dot + 1).toLowerCase()];
  if (claimed === undefined) return "application/octet-stream";
  if (claimed === "image/svg+xml") return claimed;
  return sniffMedia(head) === claimed ? claimed : "application/octet-stream";
}

/** readWholeBytes on a dropped path: the whole file (at most `maxBytes`), or too_large. */
export async function readDroppedBytes(drops: FileDropHost, path: string, opts: { maxBytes?: number; attempts?: number; signal?: { aborted: boolean } } = {}): Promise<FileBytes> {
  const maxBytes = Math.min(opts.maxBytes ?? DROPPED_BYTES_MAX, DROPPED_BYTES_MAX);
  const attempts = opts.attempts ?? 3;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const stat = await fileStat(drops, path);
    const revision = droppedRevision(stat);
    if (stat.size > maxBytes) return { path, size: stat.size, media_type: "application/octet-stream", disk_revision: revision, data: null, too_large: true };
    const parts: Uint8Array[] = [];
    let filled = 0;
    while (filled < stat.size) {
      if (opts.signal?.aborted === true) throw fail("E_CANCELLED", "read cancelled");
      const chunk = await drops.read(path, filled, Math.min(stat.size - filled, DROPPED_READ_MAX));
      if (chunk.length === 0) break;
      parts.push(chunk);
      filled += chunk.length;
    }
    const after = await drops.stat(path);
    if (!after.exists || droppedRevision(after) !== revision || filled !== stat.size) continue; // Changed mid-read: read again.
    const data = new Uint8Array(filled);
    let at = 0;
    for (const part of parts) { data.set(part, at); at += part.length; }
    return { path, size: stat.size, media_type: mediaTypeOf(path, data.subarray(0, 1024)), disk_revision: revision, data, too_large: false };
  }
  throw fail("E_REVISION_CONFLICT", `${path} kept changing while it was read`);
}
