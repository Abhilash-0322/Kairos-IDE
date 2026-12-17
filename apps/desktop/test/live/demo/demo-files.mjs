// The demo daemon's file tree: `file.list`, `file.read`, `file.stat`, and
// `file.save` over in-memory roots. The rules mirror kairosd's Files group
// (KAI-091 lane 2, services/kairosd/src/files-api, commit 4d59daa): path
// checks, directory-first listing, tiers, byte windows, line endings, and the
// revision-checked save.
import { invalid, Refusal, refuse, sha256Hex } from "./demo-errors.mjs";

const MiB = 1024 * 1024;
const FULL_MAX_BYTES = 2 * MiB;
const PLAIN_MAX_BYTES = 16 * MiB;
const LONG_LINE_CHARS = 10_000;
const BINARY_SNIFF_BYTES = 8_000;
export const READ_WINDOW_MAX = 196_608;
export const LIST_MAX_ENTRIES = 5_000;
/** A list also stops at this many encoded bytes, counting this much for its envelope. */
const LIST_MAX_BYTES = 240_000;
const LIST_FRAME_OVERHEAD = 512;
export const STAT_MAX_PATHS = 64;
/** file.diff (KAI-091 lane 9): one file's two texts share file.read's 240,000-byte budget. */
export const DIFF_TEXT_BUDGET = 240_000;
export const DEMO_BASE_OID = "6a516a1cea93e8a3c3bb39d69ff6d9cdd799e050";
export const DEMO_HEAD_OID = "7d5a6fb2c1e04f3a9b8d7c6e5f4a3b2c1d0e9f8a";

const encoder = new TextEncoder();
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossy = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
const isGitName = (name) => name.toLowerCase() === ".git";
const byName = (a, b) => a.localeCompare(b, "en", { sensitivity: "base", numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);
/** file.read_bytes (KAI-122 lane H): kairosd content.ts BYTES_PAGE_MAX, BYTES_FILE_MAX, mediaTypeOf. */
const BYTES_PAGE_MAX = 147_456;
const BYTES_FILE_MAX = 25 * MiB;
const MEDIA_BY_EXTENSION = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", pdf: "application/pdf" };
function mediaTypeOf(path, head) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const claimed = MEDIA_BY_EXTENSION[dot === -1 ? "" : name.slice(dot + 1).toLowerCase()];
  if (claimed === undefined) return "application/octet-stream";
  if (claimed === "image/svg+xml") return claimed;
  const at = (bytes, i = 0) => bytes.every((b, k) => head[i + k] === b);
  const sniff = at([0x89, 0x50, 0x4e, 0x47]) ? "image/png" : at([0xff, 0xd8, 0xff]) ? "image/jpeg" : at([0x47, 0x49, 0x46, 0x38]) ? "image/gif"
    : at([0x52, 0x49, 0x46, 0x46]) && at([0x57, 0x45, 0x42, 0x50], 8) ? "image/webp"
    : new TextDecoder("latin1").decode(head).includes("%PDF-") ? "application/pdf" : null;
  return sniff === claimed ? claimed : "application/octet-stream";
}
const revisionOf = async (bytes) => `sha256:${await sha256Hex(bytes)}`;
const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);
/** Git's default rename rule, roughly: at least half of the larger side's lines are shared. */
function similar(a, b) {
  if (same(a, b)) return true;
  const left = lineCounts(a);
  const right = lineCounts(b);
  let shared = 0;
  for (const [line, n] of left) shared += Math.min(n, right.get(line) ?? 0);
  const total = Math.max([...left.values()].reduce((x, y) => x + y, 0), [...right.values()].reduce((x, y) => x + y, 0));
  return total > 0 && shared * 2 >= total;
}
/** Lines the way `git diff --numstat` counts them, as a multiset per side. */
function lineCounts(bytes) {
  const counts = new Map();
  if (bytes === null || bytes.length === 0) return counts;
  const lines = lossy.decode(bytes).split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}
function diffEntry(path, oldPath, status, before, after) {
  const binary = [before, after].some((bytes) => bytes !== null && bytes !== undefined && bytes.subarray(0, 8_000).includes(0));
  if (binary) return { path, old_path: oldPath, status, additions: 0, deletions: 0, binary: true };
  const a = lineCounts(before ?? null);
  const b = lineCounts(after ?? null);
  let additions = 0;
  let deletions = 0;
  for (const [line, n] of b) additions += Math.max(0, n - (a.get(line) ?? 0));
  for (const [line, n] of a) deletions += Math.max(0, n - (b.get(line) ?? 0));
  return { path, old_path: oldPath, status, additions, deletions, binary: false };
}

function segmentsOf(input, { allowRoot = false } = {}) {
  const bad = (message, rule) => refuse("E_PATH_TRAVERSAL", message, { path: input.slice(0, 256), rule });
  if (input.includes("\0")) bad("a path may not contain NUL", "nul");
  if (input.includes("\\")) bad("paths use / separators; a backslash is refused", "backslash");
  if (input.startsWith("/")) bad("a path must be relative to its root", "absolute");
  const parts = input.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) bad("a path may not contain ..", "dotdot");
  if (parts.some(isGitName)) bad(".git is never listed, read, or written", "git");
  if (parts.length === 0 && !allowRoot) invalid("the path names the root, not a file", { path: input });
  return parts;
}

const hasBom = (bytes) => bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
const isBinary = (bytes) => bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
function isUtf8(bytes) {
  try { strict.decode(bytes); return true; } catch { return false; }
}
function eolOf(bytes) {
  let crlf = 0;
  let lf = 0;
  for (let at = bytes.indexOf(0x0a); at !== -1; at = bytes.indexOf(0x0a, at + 1)) {
    if (at > 0 && bytes[at - 1] === 0x0d) crlf += 1;
    else lf += 1;
  }
  if (crlf === 0 && lf === 0) return "none";
  if (crlf > 0 && lf > 0) return "mixed";
  return crlf > 0 ? "crlf" : "lf";
}
// A CRLF's CR does not count toward the line (lane 2's rule).
const hasLongLines = (bytes) => lossy.decode(bytes).split("\n").some((line) => [...line.replace(/\r$/, "")].length > LONG_LINE_CHARS);
const continuation = (byte) => (byte & 0xc0) === 0x80;
function window(bytes, offset, length, utf8) {
  let start = Math.min(offset, bytes.length);
  if (utf8) while (start < bytes.length && continuation(bytes[start])) start += 1;
  let end = Math.min(start + length, bytes.length);
  if (utf8 && end < bytes.length) while (end > start && continuation(bytes[end])) end -= 1;
  const bom = start === 0 && hasBom(bytes);
  if (bom && end < 3) end = 3;
  // A window covers at least one character when any remain, so tiny reads still advance.
  if (end === start && start < bytes.length) {
    end = start + 1;
    if (utf8) while (end < bytes.length && continuation(bytes[end])) end += 1;
  }
  const textStart = bom ? 3 : start;
  return { text: (utf8 ? strict : lossy).decode(bytes.subarray(textStart, end)), offset: start, length: end - start };
}
function encodeForSave(text, previous) {
  let body = text;
  if (previous?.bom && body.startsWith("﻿")) body = body.slice(1);
  if (previous?.eol === "crlf") body = body.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
  else if (previous?.eol === "lf") body = body.replace(/\r\n/g, "\n");
  const encoded = encoder.encode(body);
  if (!previous?.bom) return encoded;
  const bytes = new Uint8Array(encoded.length + 3);
  bytes.set([0xef, 0xbb, 0xbf]);
  bytes.set(encoded, 3);
  return bytes;
}

export class DemoFiles {
  #roots = new Map();
  #now;

  constructor(now) {
    this.#now = now;
  }

  /**
   * `files` maps a path to text or bytes; `symlinks` maps a path to its target (relative to the root).
   * `base` (workspace roots, KAI-091 lane 9) is the tree at the workspace's base commit, for file.diff.
   */
  addRoot(key, files, { age = 0, symlinks = {}, base = null } = {}) {
    const tree = { files: new Map(), dirs: new Map(), links: new Map(Object.entries(symlinks)), base: null };
    if (base !== null) tree.base = new Map(Object.entries(base).filter(([path]) => !path.split("/").some(isGitName)).map(([path, content]) => [path, typeof content === "string" ? encoder.encode(content) : content]));
    const at = this.#now() - age;
    const parents = (path) => {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i += 1) tree.dirs.set(parts.slice(0, i).join("/"), at);
    };
    for (const [path, content] of Object.entries(files)) {
      parents(path);
      tree.files.set(path, { bytes: typeof content === "string" ? encoder.encode(content) : content, mtime: at });
    }
    for (const path of tree.links.keys()) parents(path);
    this.#roots.set(key, tree);
  }

  /**
   * `file.diff` without a path (KAI-091 lane 9; kairosd services/kairosd/src/files-api/diff.ts):
   * the root against its base tree, sorted by path. A file that left one path and appeared at
   * another with the same bytes is a rename. Counts are line multiset differences, close to Git's.
   */
  diffList(key) {
    const tree = this.#tree(key);
    if (tree.base === null) refuse("E_NOT_FOUND", "the agent's workspace records no base commit", { reason: "no_base" });
    const work = new Map([...tree.files].filter(([path]) => !path.split("/").some(isGitName)).map(([path, file]) => [path, file.bytes]));
    const out = [];
    const added = [...work.keys()].filter((path) => !tree.base.has(path));
    const deleted = [...tree.base.keys()].filter((path) => !work.has(path));
    const renamedFrom = new Map();
    for (const path of added) {
      const from = deleted.find((old) => !renamedFrom.has(old) && similar(tree.base.get(old), work.get(path)));
      if (from !== undefined) renamedFrom.set(from, path);
    }
    for (const [path, bytes] of work) {
      const before = tree.base.get(path);
      const from = [...renamedFrom].find(([, to]) => to === path)?.[0];
      if (from !== undefined) out.push(diffEntry(path, from, "renamed", tree.base.get(from), bytes));
      else if (before === undefined) out.push(diffEntry(path, null, "added", null, bytes));
      else if (!same(before, bytes)) out.push(diffEntry(path, null, "modified", before, bytes));
    }
    for (const path of deleted) if (!renamedFrom.has(path)) out.push(diffEntry(path, null, "deleted", tree.base.get(path), null));
    out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { base_oid: DEMO_BASE_OID, head_oid: DEMO_HEAD_OID, files: out, truncated: false };
  }

  /** `file.diff` with a path: base text from old_path (a rename's source), work text from path. */
  diffFile(key, input, oldInput) {
    const tree = this.#tree(key);
    if (tree.base === null) refuse("E_NOT_FOUND", "the agent's workspace records no base commit", { reason: "no_base" });
    const path = segmentsOf(input).join("/");
    const oldPath = oldInput === undefined ? path : segmentsOf(oldInput).join("/");
    const base = tree.base.get(oldPath) ?? null;
    const work = tree.files.get(path)?.bytes ?? null;
    if (base === null && work === null) refuse("E_NOT_FOUND", `"${path}" is in neither the base nor the worktree`, { path });
    const answer = (fields) => ({ path, old_path: oldInput === undefined ? null : oldPath, base_oid: DEMO_BASE_OID, ...fields });
    if ([base, work].some((bytes) => bytes !== null && (isBinary(bytes) || !isUtf8(bytes)))) return answer({ base_text: null, work_text: null, binary: true, too_large: false });
    const strip = (bytes) => (bytes === null ? null : lossy.decode(hasBom(bytes) ? bytes.subarray(3) : bytes));
    const texts = [strip(base), strip(work)];
    if (encoder.encode(JSON.stringify(texts)).length > DIFF_TEXT_BUDGET) return answer({ base_text: null, work_text: null, binary: false, too_large: true });
    const eol = (bytes) => (bytes.includes(0x0d) ? "crlf" : bytes.includes(0x0a) ? "lf" : "none");
    const both = base !== null && work !== null;
    const eolChanged = both && eol(base) !== "none" && eol(work) !== "none" && eol(base) !== eol(work);
    return { ...answer({ base_text: texts[0], work_text: texts[1], binary: false, too_large: false }), eol_changed: eolChanged, bom_changed: both && hasBom(base) !== hasBom(work) };
  }

  hasRoot(key) {
    return this.#roots.has(key);
  }

  /** The text of a file, or null when it is absent. */
  text(key, path) {
    const file = this.#roots.get(key)?.files.get(path);
    return file === undefined ? null : lossy.decode(file.bytes);
  }

  /** A change made behind the app's back, as an agent editing its worktree would. */
  write(key, path, content) {
    const tree = this.#tree(key);
    const parts = segmentsOf(path);
    const at = this.#now();
    for (let i = 1; i < parts.length; i += 1) tree.dirs.set(parts.slice(0, i).join("/"), at);
    tree.files.set(parts.join("/"), { bytes: typeof content === "string" ? encoder.encode(content) : content, mtime: at });
  }

  /** Deletes one file behind the app's back (KAI-122 lane G: the evidence scenarios load a real task folder). */
  remove(key, path) {
    this.#tree(key).files.delete(segmentsOf(path).join("/"));
  }

  #tree(key) {
    return this.#roots.get(key) ?? refuse("E_NOT_FOUND", "the root directory does not exist", { reason: "root_missing" });
  }

  /** Follows symlinks segment by segment; a link must stay inside the root. */
  #resolve(tree, parts, display) {
    let path = "";
    for (let i = 0; i < parts.length; i += 1) {
      let next = path === "" ? parts[i] : `${path}/${parts[i]}`;
      const target = tree.links.get(next);
      if (target !== undefined) {
        const targetParts = target.split("/").filter((part) => part !== "" && part !== ".");
        if (target.startsWith("/") || targetParts.includes("..") || targetParts.some(isGitName)) {
          refuse("E_PATH_SYMLINK", `"${display}" passes a symlink that resolves outside the root`, { path: display });
        }
        next = targetParts.join("/");
        if (!tree.files.has(next) && !tree.dirs.has(next)) refuse("E_PATH_SYMLINK", `"${display}" passes a symlink whose target does not exist`, { path: display });
      }
      path = next;
      if (i < parts.length - 1 && !tree.dirs.has(path)) return { kind: "missing", path, parentExists: false };
    }
    if (parts.length === 0 || tree.dirs.has(path)) return { kind: "dir", path };
    if (tree.files.has(path)) return { kind: "file", path, file: tree.files.get(path) };
    return { kind: "missing", path, parentExists: true };
  }

  list(key, input, depth = 1) {
    const tree = this.#tree(key);
    const parts = segmentsOf(input, { allowRoot: true });
    const display = parts.join("/");
    const found = this.#resolve(tree, parts, display);
    if (found.kind === "missing") refuse("E_NOT_FOUND", `"${display}" does not exist`, { path: display });
    if (found.kind !== "dir") invalid(`"${display}" is not a directory`, { path: display });
    const entries = [];
    const encodedSize = (value) => encoder.encode(JSON.stringify(value)).length;
    let listed = LIST_FRAME_OVERHEAD + encodedSize(display);
    let truncated = false;
    const walk = (dir, shown, level) => {
      const prefix = dir === "" ? "" : `${dir}/`;
      const rows = [];
      const add = (path, kind, size, mtime) => {
        if (!path.startsWith(prefix)) return;
        const name = path.slice(prefix.length);
        if (name.includes("/") || name === "" || isGitName(name)) return;
        rows.push({ name, kind, size, mtime });
      };
      for (const [path, mtime] of tree.dirs) add(path, "dir", null, mtime);
      for (const [path, file] of tree.files) add(path, "file", file.bytes.length, file.mtime);
      for (const [path, target] of tree.links) add(path, "symlink", target.length, this.#now());
      rows.sort((a, b) => ((a.kind === "dir") === (b.kind === "dir") ? byName(a.name, b.name) : a.kind === "dir" ? -1 : 1));
      for (const row of rows) {
        const path = shown === "" ? row.name : `${shown}/${row.name}`;
        const entry = { name: row.name, path, kind: row.kind, size: row.size, mtime_ms: Math.floor(row.mtime) };
        const size = encodedSize(entry) + 1;
        if (entries.length >= LIST_MAX_ENTRIES || listed + size > LIST_MAX_BYTES) { truncated = true; return; }
        entries.push(entry);
        listed += size;
        if (row.kind === "dir" && level < depth) walk(`${prefix}${row.name}`, path, level + 1);
        if (truncated) return;
      }
    };
    walk(found.path, display, 1);
    return { path: display, entries, truncated };
  }

  async read(key, input, offset = 0, length = READ_WINDOW_MAX) {
    const tree = this.#tree(key);
    const parts = segmentsOf(input);
    const display = parts.join("/");
    const found = this.#resolve(tree, parts, display);
    if (found.kind === "missing") refuse("E_NOT_FOUND", `"${display}" does not exist`, { path: display });
    if (found.kind !== "file") invalid(`"${display}" is not a regular file`, { path: display });
    const { bytes, mtime } = found.file;
    const binary = isBinary(bytes);
    const utf8 = !binary && isUtf8(bytes);
    const tier = binary ? "binary" : bytes.length <= FULL_MAX_BYTES ? "full" : bytes.length <= PLAIN_MAX_BYTES ? "plain" : "viewer";
    const base = { path: display, tier, encoding: !utf8 ? "other" : hasBom(bytes) ? "utf-8-bom" : "utf-8", bytes: bytes.length, disk_revision: await revisionOf(bytes), mtime_ms: Math.floor(mtime) };
    if (binary) return { ...base, eol: "none", text: null, truncated: false, long_lines: false, offset: 0, length: 0 };
    const cut = window(bytes, offset, Math.min(length, READ_WINDOW_MAX), utf8);
    return { ...base, eol: eolOf(bytes), long_lines: hasLongLines(bytes), text: cut.text, offset: cut.offset, length: cut.length,
      truncated: !(cut.offset === 0 && cut.offset + cut.length >= bytes.length) };
  }

  /** `file.read_bytes` (KAI-122 lane H; kairosd files-api/service.ts readBytes): one base64 page. */
  async readBytes(key, input, offset = 0, length = BYTES_PAGE_MAX) {
    const tree = this.#tree(key);
    const parts = segmentsOf(input);
    const display = parts.join("/");
    const found = this.#resolve(tree, parts, display);
    if (found.kind === "missing") refuse("E_NOT_FOUND", `"${display}" does not exist`, { path: display });
    if (found.kind !== "file") invalid(`"${display}" is not a regular file`, { path: display });
    const { bytes, mtime } = found.file;
    const base = { path: display, size: bytes.length, media_type: mediaTypeOf(display, bytes.subarray(0, 1024)), mtime_ms: Math.floor(mtime) };
    if (bytes.length > BYTES_FILE_MAX) return { ...base, disk_revision: null, offset: 0, length: 0, data_base64: "", eof: true, too_large: true };
    const start = Math.min(offset, bytes.length);
    const page = bytes.subarray(start, Math.min(bytes.length, start + Math.min(length, BYTES_PAGE_MAX)));
    let binary = "";
    for (let i = 0; i < page.length; i += 0x8000) binary += String.fromCharCode(...page.subarray(i, i + 0x8000));
    return { ...base, disk_revision: await revisionOf(bytes), offset: start, length: page.length, data_base64: btoa(binary), eof: start + page.length >= bytes.length, too_large: false };
  }

  async stat(key, paths) {
    if (!Array.isArray(paths)) invalid("paths must be an array");
    if (paths.length > STAT_MAX_PATHS) invalid(`file.stat takes at most ${STAT_MAX_PATHS} paths`);
    const tree = this.#tree(key);
    const entries = [];
    const missing = (path) => ({ path, exists: false, kind: null, disk_revision: null, size: null, mtime_ms: null });
    for (const raw of paths) {
      // One refused path answers in its own entry, so a poll of open documents keeps working.
      try {
        const parts = segmentsOf(String(raw));
        const display = parts.join("/");
        const found = this.#resolve(tree, parts, display);
        if (found.kind === "missing") {
          entries.push(missing(display));
          continue;
        }
        const file = found.kind === "file" ? found.file : null;
        entries.push({ path: display, exists: true, kind: tree.links.has(display) ? "symlink" : found.kind,
          disk_revision: file === null ? null : await revisionOf(file.bytes), size: file === null ? null : file.bytes.length,
          mtime_ms: Math.floor(file === null ? tree.dirs.get(found.path) : file.mtime) });
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        entries.push({ ...missing(String(raw).slice(0, 4096) || "."), error: { code: error.code, message: error.message } });
      }
    }
    return { entries };
  }

  async save(key, input, text, expected) {
    const tree = this.#tree(key);
    const parts = segmentsOf(String(input));
    const display = parts.join("/");
    if (typeof text !== "string") invalid("text must be a string");
    for (;;) {
      const found = this.#resolve(tree, parts, display);
      if (found.kind === "missing" && !found.parentExists) refuse("E_NOT_FOUND", `the folder that would hold "${display}" does not exist`, { path: display });
      if (found.kind === "dir") invalid(`"${display}" is not a regular file`, { path: display });
      const before = found.kind === "file" ? found.file : null;
      if (before !== null && before.bytes.length > PLAIN_MAX_BYTES) refuse("E_READ_ONLY", `"${display}" is larger than 16 MiB, so it opens read-only`, { path: display, reason: "size" });
      if (before !== null && (isBinary(before.bytes) || !isUtf8(before.bytes))) refuse("E_READ_ONLY", `"${display}" is not UTF-8 text, so it opens read-only`, { path: display, reason: "encoding" });
      const beforeRevision = before === null ? null : await revisionOf(before.bytes);
      const bytes = encodeForSave(text, before === null ? null : { bom: hasBom(before.bytes), eol: eolOf(before.bytes) });
      const revision = await revisionOf(bytes);
      // Another save may have landed while the digests ran.
      if ((tree.files.get(found.path) ?? null) !== before) continue;
      const result = { path: display, disk_revision: revision, bytes: bytes.length };
      if (beforeRevision === revision) return result;
      if ((expected ?? null) !== beforeRevision) refuse("E_REVISION_CONFLICT", `"${display}" changed on disk since it was read`, { disk_revision: beforeRevision, path: display });
      tree.files.set(found.path, { bytes, mtime: this.#now() });
      return result;
    }
  }
}
