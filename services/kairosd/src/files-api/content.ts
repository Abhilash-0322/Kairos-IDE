// Content rules for the Files group (master plan M17 "File limits"; draft M17 section 6): tiers,
// binary detection, encoding, line endings, long lines, and the byte windows a read returns.
// The numbers are M17's unmeasured starting points, calibrated in the editing gate.
import { createHash } from "node:crypto";

export const MiB = 1024 * 1024;
/** At most this many bytes get the full editor. */
export const FULL_MAX_BYTES = 2 * MiB;
/** At most this many bytes get plain editing; larger files get the read-only viewer. */
export const PLAIN_MAX_BYTES = 16 * MiB;
/** A line longer than this many characters (code points) disables highlighting. */
export const LONG_LINE_CHARS = 10_000;
/** Git's heuristic: a NUL byte in the first 8,000 bytes marks a binary file. */
export const BINARY_SNIFF_BYTES = 8_000;
/**
 * The most file bytes one `file.read` response carries. A KSP control body is at most
 * 262,144 bytes (M4 section 8.1); this leaves room for JSON escaping and the other fields.
 */
export const READ_WINDOW_MAX = 196_608;
/** Escaped text above this many bytes shrinks the window (control characters escape to 6 bytes). */
export const READ_TEXT_BUDGET = 240_000;

export type Tier = "full" | "plain" | "viewer" | "binary";
export type Encoding = "utf-8" | "utf-8-bom" | "other";
export type Eol = "lf" | "crlf" | "mixed" | "none";

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossy = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

export const diskRevision = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export function hasBom(bytes: Buffer): boolean {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

export function isBinary(head: Buffer): boolean {
  return head.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

export function tierOf(size: number, binary: boolean): Tier {
  if (binary) return "binary";
  if (size <= FULL_MAX_BYTES) return "full";
  if (size <= PLAIN_MAX_BYTES) return "plain";
  return "viewer";
}

/** True when the bytes are valid UTF-8. */
export function isUtf8(bytes: Buffer): boolean {
  try {
    decoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Line endings: CRLF pairs against bare LFs. A bare CR is neither and is left alone. The scans
 * run in the regex engine over a latin1 view, so a 16 MiB file of newlines stays a few ms.
 */
export function eolOf(bytes: Buffer): Eol {
  const text = bytes.toString("latin1");
  const crlf = text.includes("\r\n");
  const bare = /(?:^|[^\r])\n/.test(text);
  if (!crlf && !bare) return "none";
  if (crlf && bare) return "mixed";
  return crlf ? "crlf" : "lf";
}

/**
 * Whether any line holds more than LONG_LINE_CHARS code points (UTF-8 lead bytes; a CRLF's CR
 * does not count). Lines are found with Buffer.indexOf, never a `{n,}` regex: that overflowed
 * the regex engine's stack on a 16 MiB single-line file (KAI-091 review fix regression).
 */
export function hasLongLines(bytes: Buffer): boolean {
  let start = 0;
  for (;;) {
    // Short lines are skipped in bulk: the last newline within LONG_LINE_CHARS bytes of the line
    // start ends a line that is short in bytes, so a file of short lines costs about one step per
    // 10,000 bytes instead of one per line.
    if (bytes.length - start <= LONG_LINE_CHARS) return false;
    const near = bytes.lastIndexOf(0x0a, start + LONG_LINE_CHARS);
    if (near >= start) {
      start = near + 1;
      continue;
    }
    const end = bytes.indexOf(0x0a, start);
    const stop = end === -1 ? bytes.length : end > start && bytes[end - 1] === 0x0d ? end - 1 : end;
    // A line under the limit in bytes is under it in code points too; only longer ones are counted.
    if (stop - start > LONG_LINE_CHARS) {
      const continuation = bytes.toString("latin1", start, stop).replace(/[^\x80-\xbf]+/g, "").length;
      if (stop - start - continuation > LONG_LINE_CHARS) return true;
    }
    if (end === -1) return false;
    start = end + 1;
  }
}

/** Moves a byte offset forward past UTF-8 continuation bytes, to the next character start. */
export function alignStart(bytes: Buffer, at: number): number {
  let i = Math.min(at, bytes.length);
  while (i < bytes.length && (bytes[i]! & 0xc0) === 0x80) i += 1;
  return i;
}

/**
 * Moves an exclusive end offset back so the window never splits a character. When `bytes` is a
 * slice that stops before the file does (`eof` false), a character the slice cuts is dropped too.
 */
export function alignEnd(bytes: Buffer, end: number, eof = true): number {
  const i = Math.min(end, bytes.length);
  if (i === 0) return 0;
  if (i === bytes.length) {
    if (eof) return i;
    let lead = i - 1;
    while (lead > 0 && i - lead < 4 && (bytes[lead]! & 0xc0) === 0x80) lead -= 1;
    const first = bytes[lead]!;
    const size = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
    return lead + size > i ? lead : i;
  }
  let at = i;
  while (at > 0 && (bytes[at]! & 0xc0) === 0x80) at -= 1;
  return at;
}

export type Window = { text: string; offset: number; length: number };

/**
 * The text of `file` from `offset` for up to `length` bytes, both moved to character boundaries,
 * with a leading BOM left out of the text but inside the window. `file` is the whole file when it
 * is in memory, or a slice that starts at `base`; `eof` says whether the slice reaches the file's
 * end. A window always covers at least one character (or the whole BOM) when any remain, so a
 * client paging with a tiny `length` still makes progress.
 */
export function windowText(file: Buffer, base: number, offset: number, length: number, utf8: boolean, eof = true): Window {
  const from = Math.max(offset - base, 0);
  const windowStart = utf8 ? alignStart(file, from) : Math.min(from, file.length);
  let end = utf8 ? alignEnd(file, windowStart + length, eof) : Math.min(windowStart + length, file.length);
  if (end < windowStart) end = windowStart;
  const bomHere = base + windowStart === 0 && hasBom(file);
  if (bomHere && end < 3) end = 3;
  if (end === windowStart && windowStart < file.length) end = utf8 ? Math.min(alignStart(file, windowStart + 1), file.length) : windowStart + 1;
  const textStart = bomHere ? 3 : windowStart;
  const decode = (to: number) => (utf8 ? decoder : lossy).decode(file.subarray(Math.min(textStart, to), to));
  let text = decode(end);
  // A control-heavy window escapes past the frame budget: shrink it on a character boundary.
  while (Buffer.byteLength(JSON.stringify(text)) > READ_TEXT_BUDGET && end - textStart > 1) {
    const half = windowStart + Math.floor((end - windowStart) / 2);
    const next = utf8 ? alignEnd(file, half) : half;
    end = next > textStart ? next : Math.min(textStart + 1, file.length);
    text = decode(end);
  }
  return { text, offset: base + windowStart, length: end - windowStart };
}

/**
 * The bytes a save writes (draft M17 section 7): the file's BOM is kept, and a CRLF or LF file
 * keeps its ending, whatever the editor sent. Mixed, none, and new files are written as sent.
 */
export function encodeForSave(text: string, previous: { bom: boolean; eol: Eol } | null): Buffer {
  let body = text;
  if (previous !== null && previous.bom && body.startsWith("﻿")) body = body.slice(1);
  if (previous?.eol === "crlf") body = body.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
  else if (previous?.eol === "lf") body = body.replace(/\r\n/g, "\n");
  const encoded = Buffer.from(body, "utf8");
  return previous?.bom ? Buffer.concat([BOM, encoded]) : encoded;
}

/**
 * `file.read_bytes` (KAI-122 lane H): one page carries at most this many file bytes. It is
 * canvas.read's page: base64 makes it 196,608 characters, inside the 262,144-byte control body.
 */
export const BYTES_PAGE_MAX = 147_456;
/** The largest file `file.read_bytes` serves (25 MiB, about 178 pages); a larger one answers `too_large`. */
export const BYTES_FILE_MAX = 25 * MiB;

const MEDIA_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  svg: "image/svg+xml", pdf: "application/pdf",
};

/** The type a file's leading bytes announce, for the formats whose extension we trust only when they agree. */
function sniffMedia(head: Buffer): string | null {
  const starts = (bytes: readonly number[], at = 0) => head.length >= at + bytes.length && bytes.every((b, i) => head[at + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  // %PDF- may follow a little junk; readers accept it within the first 1,024 bytes.
  const pdfAt = head.subarray(0, 1024).indexOf("%PDF-");
  if (pdfAt !== -1) return "application/pdf";
  return null;
}

/**
 * The media type `file.read_bytes` reports. Images and PDF are named by extension and must match
 * their magic bytes (a renamed file answers application/octet-stream, so a viewer never feeds a
 * decoder the wrong format); SVG is text and is named by extension alone. Everything else is
 * application/octet-stream.
 */
export function mediaTypeOf(path: string, head: Buffer): string {
  const dot = path.lastIndexOf(".");
  const ext = dot === -1 || dot < path.lastIndexOf("/") ? "" : path.slice(dot + 1).toLowerCase();
  const claimed = MEDIA_BY_EXTENSION[ext];
  if (claimed === undefined) return "application/octet-stream";
  if (claimed === "image/svg+xml") return claimed;
  return sniffMedia(head) === claimed ? claimed : "application/octet-stream";
}
