// KAI-338: pure link parser for Agent Chat, QChat, and Terminal. Recognizes:
// - Markdown [label](target) links (file links and http/https web links)
// - file:// URIs (including %20 and localhost)
// - http:// and https:// web URLs
// - Absolute paths (/Users/..., including macOS "Application Support" / "Mobile Documents" spaces)
// - ~/ paths, ./ / ../ relative paths, dir/file.ext paths, and known bare filenames with optional :line[:col] / #Lline[-Lend]
// Never emits raw href attributes: callers render <button type="button"> or xterm ILink.

export type ChatFileLink = {
  /** Normalized target path (file:// prefix and line/column suffix stripped). */
  path: string;
  /** Original matched text or href. */
  raw: string;
  line: number | null;
  endLine: number | null;
  column: number | null;
};

export type ChatTextSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; label: string; link: ChatFileLink };

export type ChatInlineSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; label: string; link: ChatFileLink; rawLength?: number }
  | { kind: "web"; label: string; url: string; rawLength?: number };

export type TerminalLinkSpan = {
  /** 0-based inclusive start index inside the logical line text. */
  start: number;
  /** 0-based exclusive end index inside the logical line text. */
  end: number;
  text: string;
  kind: "file" | "web";
  file?: ChatFileLink;
  url?: string;
};

const KNOWN_EXTENSIONS: ReadonlySet<string> = new Set([
  "md", "markdown", "mdown", "mdx", "txt", "log", "csv", "tsv", "json", "jsonl", "jsonc",
  "yaml", "yml", "toml", "xml", "svg", "html", "htm", "css", "scss", "less",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "rs", "py", "rb", "go", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cc", "cs",
  "sh", "zsh", "bash", "fish", "sql", "graphql", "gql", "prisma", "proto", "tex", "bib",
  "diff", "patch", "lock", "env", "ini", "cfg", "conf",
  "pdf", "rtf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key",
  "png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff", "bmp", "ico",
  "mp4", "mov", "m4v", "mp3", "m4a", "wav",
]);

/** Non-file URI schemes that must never be treated as local file links. */
const OTHER_SCHEME = /^(?!file:\/\/)[a-z][a-z0-9+.-]*:/i;
const WEB_SCHEME = /^https?:\/\//i;

/**
 * Matches:
 * 1) Markdown links [label](target) (group 1=label, group 2=target; allows spaces inside file:// or path targets)
 * 2) file:// URIs
 * 3) Other URLs (http/https handled as web links; other schemes skipped whole)
 * 4) Absolute or ~/ paths (allowing known macOS folder names with spaces such as "Application Support")
 * 5) ./ or ../ relative paths
 * 6) dir/file.ext relative paths
 * 7) bare file.ext with optional :line[:col] / #Lline[-Lend]
 */
const SPACE_SEG = "(?:Application Support|Mobile Documents|Google Drive|Creative Cloud|iCloud Drive|OneDrive - [^/]+)";
const PATH_CHAR = "[A-Za-z0-9._@+\\-/%:]";
const LOC_SUFFIX = "(?::\\d+(?::\\d+)?|#L\\d+(?:-L?\\d+)?)?";

const TOKEN_RE = new RegExp(
  [
    "\\[([^\\]\\n]+)\\]\\(([^)\\n]+)\\)",
    "file://(?:localhost)?(?:\\/" + SPACE_SEG + "|[^\\s<>)\"'`\\]])+",
    "(?:[a-z][a-z0-9+.-]*://[^\\s<>)\"'`\\]]+)",
    "(?:~/|/(?!/))(?:" + SPACE_SEG + "|" + PATH_CHAR + ")+" + LOC_SUFFIX,
    "\\.{1,2}/" + PATH_CHAR + "+" + LOC_SUFFIX,
    "[A-Za-z0-9._-]+(?:/[A-Za-z0-9._@+\\-%]+)+\\.[A-Za-z0-9]+" + LOC_SUFFIX,
    "[A-Za-z0-9._-]+\\.[A-Za-z0-9]{1,10}" + LOC_SUFFIX,
  ].join("|"),
  "gi",
);

/** Only explicit file:// and http(s):// URIs inside monospace `<pre>` blocks. */
const URI_ONLY_RE = /file:\/\/(?:localhost)?[^\s<>)"'`\]]+|https?:\/\/[^\s<>)"'`\]]+/gi;

const TRAILING_PUNCT = /[.,;>'"!?)]$/;

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

function trimTrailing(raw: string): { core: string; suffix: string } {
  let core = raw;
  let suffix = "";
  while (core.length > 0 && TRAILING_PUNCT.test(core)) {
    const last = core[core.length - 1]!;
    if (last === ")") {
      const opens = (core.match(/\(/g) ?? []).length;
      const closes = (core.match(/\)/g) ?? []).length;
      if (closes <= opens) break;
    }
    suffix = last + suffix;
    core = core.slice(0, -1);
  }
  return { core, suffix };
}

/** Splits optional `#L12`, `#L12-L20`, `:12`, or `:12:5` suffixes from a path. */
function splitLocation(input: string): { path: string; line: number | null; endLine: number | null; column: number | null } {
  const hash = /#L(\d+)(?:-L?(\d+))?$/i.exec(input);
  if (hash !== null) {
    return {
      path: input.slice(0, hash.index),
      line: Number(hash[1]),
      endLine: hash[2] !== undefined ? Number(hash[2]) : null,
      column: null,
    };
  }
  const col = /:(\d+)(?::(\d+))?$/.exec(input);
  if (col !== null) {
    return {
      path: input.slice(0, col.index),
      line: Number(col[1]),
      endLine: null,
      column: col[2] !== undefined ? Number(col[2]) : null,
    };
  }
  return { path: input, line: null, endLine: null, column: null };
}

function safeWebUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.username === "" && url.password === "" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Classifies a candidate href or token as a file link, or returns null when it
 * is a web/non-file URI, plain prose, or not plausibly a file path.
 */
export function parseChatFileLink(raw: string, opts: { explicit?: boolean } = {}): ChatFileLink | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  if (OTHER_SCHEME.test(trimmed)) return null;
  // Protocol-relative URLs (//example.com/...) are web links, not local files.
  if (trimmed.startsWith("//")) return null;

  const loc = splitLocation(trimmed);
  let target = loc.path;
  if (target === "") return null;

  const isFileUri = /^file:\/\//i.test(target);
  if (isFileUri) {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return null;
    }
    if (url.protocol !== "file:") return null;
    if (url.hostname !== "" && url.hostname.toLowerCase() !== "localhost") return null;
    try {
      target = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    if (url.hash !== "" && loc.line === null) {
      const frag = splitLocation(url.hash);
      if (frag.line !== null) {
        return { path: target, raw: trimmed, line: frag.line, endLine: frag.endLine, column: null };
      }
    }
    return { path: target, raw: trimmed, line: loc.line, endLine: loc.endLine, column: loc.column };
  }

  if (target.includes("\\") || target.includes("\0")) return null;
  const isAbs = target.startsWith("/") || target.startsWith("~/");
  const isRelDot = target.startsWith("./") || target.startsWith("../");
  const hasSlash = target.includes("/");
  const ext = extensionOf(target);
  const knownExt = KNOWN_EXTENSIONS.has(ext);

  if (opts.explicit === true) {
    if (isAbs || isRelDot || hasSlash || knownExt) {
      return { path: target, raw: trimmed, line: loc.line, endLine: loc.endLine, column: loc.column };
    }
    return null;
  }

  if (isAbs) {
    if (target.length < 3 || /^\/\d+\/\d+/.test(target)) return null;
    if (!knownExt && target.split("/").filter(Boolean).length < 2) return null;
    return { path: target, raw: trimmed, line: loc.line, endLine: loc.endLine, column: loc.column };
  }
  if (isRelDot) {
    if (target.length < 3) return null;
    return { path: target, raw: trimmed, line: loc.line, endLine: loc.endLine, column: loc.column };
  }
  if (knownExt) {
    if (/^v?\d+\.\d+$/i.test(target)) return null;
    return { path: target, raw: trimmed, line: loc.line, endLine: loc.endLine, column: loc.column };
  }
  return null;
}

/**
 * Splits a text run into plain text, clickable file links, and optional clickable http(s) web links.
 * Safe for both prose and inline `code` runs.
 */
export function splitChatInlineLinks(text: string, opts: { includeWeb?: boolean; uriOnly?: boolean } = {}): ChatInlineSegment[] {
  if (text === "" || (!text.includes("/") && !text.includes(".") && !text.includes("file:") && !text.includes("http"))) {
    return [{ kind: "text", text }];
  }
  const re = opts.uriOnly === true ? URI_ONLY_RE : TOKEN_RE;
  const out: ChatInlineSegment[] = [];
  let cursor = 0;
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const full = match[0];
    let label: string;
    let core: string;
    let suffix = "";
    let explicit = false;
    if (opts.uriOnly !== true && match[1] !== undefined && match[2] !== undefined) {
      label = match[1];
      core = match[2].trim();
      explicit = true;
    } else {
      const trimmed = trimTrailing(full);
      core = trimmed.core;
      suffix = trimmed.suffix;
      label = core;
    }
    if (OTHER_SCHEME.test(core)) {
      if (opts.includeWeb === true && WEB_SCHEME.test(core)) {
        const url = safeWebUrl(core);
        if (url === null) continue;
        if (start > cursor) out.push({ kind: "text", text: text.slice(cursor, start) });
        out.push({ kind: "web", label, url, rawLength: full.length - suffix.length });
        if (suffix !== "") out.push({ kind: "text", text: suffix });
        cursor = start + full.length;
      }
      continue;
    }
    const link = parseChatFileLink(core, { explicit });
    if (link === null) continue;
    if (start > cursor) out.push({ kind: "text", text: text.slice(cursor, start) });
    out.push({ kind: "link", label, link, rawLength: full.length - suffix.length });
    if (suffix !== "") out.push({ kind: "text", text: suffix });
    cursor = start + full.length;
  }
  if (cursor === 0) return [{ kind: "text", text }];
  if (cursor < text.length) out.push({ kind: "text", text: text.slice(cursor) });
  return out;
}

/** Backwards-compatible file-only splitter for callers that do not handle web links. */
export function splitChatLinks(text: string): ChatTextSegment[] {
  return splitChatInlineLinks(text, { includeWeb: false }).map((seg) => (
    seg.kind === "web" ? { kind: "text", text: seg.label } : seg
  ));
}

/** Finds clickable file and web link character spans inside a terminal logical line. */
export function findTerminalLinks(text: string): TerminalLinkSpan[] {
  if (text === "" || (!text.includes("/") && !text.includes(".") && !text.includes("file:") && !text.includes("http"))) {
    return [];
  }
  const out: TerminalLinkSpan[] = [];
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(text)) !== null) {
    const start = match.index;
    const full = match[0];
    // For Markdown [label](target), link the target span itself inside terminal text.
    const isMd = match[1] !== undefined && match[2] !== undefined;
    const rawCore = isMd ? match[2]!.trim() : full;
    const { core, suffix } = isMd ? { core: rawCore, suffix: "" } : trimTrailing(rawCore);
    const spanStart = isMd ? start + full.indexOf(match[2]!) : start;
    const spanEnd = spanStart + core.length;
    if (OTHER_SCHEME.test(core)) {
      if (WEB_SCHEME.test(core)) {
        const url = safeWebUrl(core);
        if (url !== null) out.push({ start: spanStart, end: spanEnd, text: url, kind: "web", url });
      }
      continue;
    }
    const file = parseChatFileLink(core, { explicit: isMd });
    if (file !== null) {
      out.push({ start: spanStart, end: spanEnd, text: core, kind: "file", file });
      void suffix;
    }
  }
  return out;
}

/** Human-readable tooltip for a file link. */
export function chatFileLinkTitle(link: ChatFileLink): string {
  const loc = link.line === null ? "" : link.endLine !== null ? ` (line ${link.line}–${link.endLine})` : link.column !== null ? ` (line ${link.line}, col ${link.column})` : ` (line ${link.line})`;
  return `Open in Review: ${link.path}${loc}`;
}
