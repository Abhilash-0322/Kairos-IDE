// M18 evidence model (KAI-091 Lane 4; sections and links KAI-122 lane G). The Evidence tab is
// split into sections, each a pure function of the task folder's listing and documents:
//
//   Task documents       data.md first (standing instructions), plan.md, agent-log.md, then
//                        the root's other Markdown files (prompts.md, links.md) by name.
//   Links                justification and research: Focus Queue's "context and evidence
//                        links" (ECCFocusQueue TaskContext.evidenceLinks, DashboardLink
//                        label/url/type, Persistence.addTicketLink). Kairos has no task-links
//                        field, so links come from the task's own documents: links.md first
//                        (the stand-in for addTicketLink; agents append `- [label](url)`),
//                        then plan.md, data.md and agent-log.md. One link per URL, the first
//                        label wins; every link has a label; a link must resolve (http(s),
//                        or a file inside the task folder, or an absolute path); a link to a
//                        task document already listed is not repeated (FQ: data.md).
//   Test results         *.log, JUnit/xUnit XML, TAP, screenshot manifests, and files or
//                        folders named for tests or CI (test, ci, junit, results, gate...).
//   Reports              handoffs, audits, reviews and other documents (md, pdf, html, txt).
//   Screenshots and media  images and video anywhere under evidence/, subfolders included.
//   Scripts              harness and scenario scripts (mjs, js, ts, sh, py...).
//   Other                everything else, plus folders deeper than the listing depth.
//
// Files under evidence/ are listed EVIDENCE_DEPTH levels deep and keep recorded order inside
// their folder: oldest mtime first, name as the tie-break. Folders sort by path, top level first.
import type { FileEntry } from "../api/files.js";
import { isSafeRelativePath } from "../workbench/panels.js";
import { parseMarkdown, type Block, type Inline } from "./md-parser.js";

export const LEAD_DOCUMENTS = ["data.md", "plan.md", "agent-log.md"] as const;
/** The task-folder file agents append links to: `- [label](url)` lines (KAI-122 lane G). */
export const LINKS_DOCUMENT = "links.md";
/** Documents scanned for links, in this order (links.md is the explicit record, so it leads). */
export const LINK_SOURCES = [LINKS_DOCUMENT, "plan.md", "data.md", "agent-log.md"] as const;
export const EVIDENCE_DIR = "evidence";
/** evidence/ is listed this many levels deep (evidence/lane-e/after/x.png is 3). */
export const EVIDENCE_DEPTH = 4;
/** Rows a section shows before its "Show more" button; each press shows this many more. */
export const SECTION_PAGE = 40;

export type SectionId = "task" | "links" | "tests" | "reports" | "media" | "scripts" | "other";
export const SECTION_ORDER: readonly SectionId[] = ["task", "links", "tests", "reports", "media", "scripts", "other"];
export const SECTION_LABELS: Readonly<Record<SectionId, string>> = {
  task: "Task documents",
  links: "Links",
  tests: "Test results",
  reports: "Reports",
  media: "Screenshots and media",
  scripts: "Scripts",
  other: "Other",
};

export type EvidenceFile = {
  kind: "file";
  /** Task-root-relative path (what openDocument takes). */
  path: string;
  label: string;
  /** Folder below evidence/ ("" for the top level and for task documents). */
  folder: string;
  section: Exclude<SectionId, "links">;
  size: number | null;
  mtimeMs: number | null;
};
/** A folder below the listing depth; opening it shows the task's file tree. */
export type EvidenceFolder = { kind: "folder"; path: string; label: string; folder: string; section: "other"; size: null; mtimeMs: number | null };
/** Focus Queue DashboardLink.type, refined: the icon and the small type label come from it. */
export type LinkType = "pr" | "commit" | "issue" | "github" | "docs" | "web" | "file" | "path";
export type LinkTarget = { kind: "web"; url: string } | { kind: "file"; path: string } | { kind: "path"; path: string };
export type EvidenceLink = { kind: "link"; label: string; url: string; type: LinkType; target: LinkTarget; source: string; section: "links" };
export type EvidenceItem = EvidenceFile | EvidenceFolder | EvidenceLink;
export type EvidenceSection = { id: SectionId; label: string; items: EvidenceItem[] };

export const LINK_TYPE_LABELS: Readonly<Record<LinkType, string>> = {
  pr: "Pull request", commit: "Commit", issue: "Issue", github: "GitHub", docs: "Docs", web: "Web", file: "Task file", path: "Local path",
};

// ---------------------------------------------------------------- files

const ext = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};
const MEDIA = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "heic", "bmp", "tif", "tiff", "svg", "mp4", "mov", "m4v", "webm", "mkv"]);
const LOGS = new Set(["log", "tap", "trx", "junit", "out"]);
const SCRIPTS = new Set(["mjs", "cjs", "js", "ts", "mts", "tsx", "sh", "zsh", "bash", "py", "rb", "swift", "applescript"]);
const DOCUMENTS = new Set(["md", "markdown", "mdown", "pdf", "html", "htm", "txt", "rtf", "docx"]);
const TEST_WORDS = new Set(["test", "tests", "testing", "ci", "junit", "xunit", "result", "results", "gate", "gates", "coverage", "smoke", "e2e", "bench", "benchmark", "perf", "manifest"]);

const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== "");

/**
 * The section of one file below evidence/. `path` is relative to evidence/ (folders included),
 * so a folder's name counts: evidence/ci/run.txt is a test result.
 */
export function classifyEvidence(path: string): Exclude<SectionId, "task" | "links"> {
  const parts = path.split("/").filter((p) => p !== "");
  const name = parts.at(-1) ?? "";
  const e = ext(name);
  if (MEDIA.has(e)) return "media";
  if (SCRIPTS.has(e)) return "scripts";
  if (LOGS.has(e)) return "tests";
  const stem = e === "" ? name : name.slice(0, -(e.length + 1));
  const nameTest = words(stem).some((w) => TEST_WORDS.has(w));
  const folderTest = parts.slice(0, -1).some((folder) => words(folder).some((w) => TEST_WORDS.has(w)));
  if (e === "xml") return nameTest || folderTest || /junit|xunit/i.test(stem) ? "tests" : "other";
  // Plain text in a test or CI folder is output; an authored document there is still a report.
  if (nameTest || (folderTest && !(DOCUMENTS.has(e) && e !== "txt"))) return "tests";
  if (DOCUMENTS.has(e)) return "reports";
  if (folderTest) return "tests";
  return "other";
}

function evidencePath(entry: FileEntry): string {
  return entry.path.startsWith(`${EVIDENCE_DIR}/`) ? entry.path : `${EVIDENCE_DIR}/${entry.path.replace(/^\/+/, "")}`;
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const hidden = (path: string): boolean => path.split("/").some((part) => part.startsWith("."));

/** Task documents: data.md, plan.md, agent-log.md, then other root Markdown files by name. */
export function taskDocuments(rootEntries: FileEntry[]): EvidenceFile[] {
  const top = rootEntries.filter((e) => e.kind !== "dir" && !e.path.replace(/^\/+/, "").includes("/") && !e.name.startsWith("."));
  const out: EvidenceFile[] = [];
  const row = (entry: FileEntry): EvidenceFile => ({ kind: "file", path: entry.name, label: entry.name, folder: "", section: "task", size: entry.size, mtimeMs: entry.mtime_ms });
  for (const name of LEAD_DOCUMENTS) {
    const entry = top.find((e) => e.name === name);
    if (entry !== undefined) out.push(row(entry));
  }
  const rest = top.filter((e) => /\.(md|markdown)$/i.test(e.name) && !(LEAD_DOCUMENTS as readonly string[]).includes(e.name));
  rest.sort((a, b) => byName(a.name, b.name));
  for (const entry of rest) out.push(row(entry));
  return out;
}

/**
 * Every file below evidence/ with its section, in recorded order inside each folder. A folder at
 * the listing depth (its contents were not listed) becomes an "Other" folder row.
 */
export function evidenceFiles(evidenceEntries: FileEntry[], depth = EVIDENCE_DEPTH): Array<EvidenceFile | EvidenceFolder> {
  const files: EvidenceFile[] = [];
  const deep: EvidenceFolder[] = [];
  for (const entry of evidenceEntries) {
    const path = evidencePath(entry);
    const rel = path.slice(EVIDENCE_DIR.length + 1);
    if (rel === "" || hidden(rel)) continue;
    const slash = rel.lastIndexOf("/");
    const folder = slash < 0 ? "" : rel.slice(0, slash);
    if (entry.kind === "dir") {
      if (rel.split("/").length >= depth) deep.push({ kind: "folder", path, label: `${rel}/`, folder, section: "other", size: null, mtimeMs: entry.mtime_ms });
      continue;
    }
    files.push({ kind: "file", path, label: entry.name, folder, section: classifyEvidence(rel), size: entry.size, mtimeMs: entry.mtime_ms });
  }
  files.sort((a, b) => byName(a.folder, b.folder) || ((a.mtimeMs ?? 0) - (b.mtimeMs ?? 0)) || byName(a.label, b.label));
  deep.sort((a, b) => byName(a.path, b.path));
  return [...files, ...deep];
}

// ---------------------------------------------------------------- links

const BARE_URL = /https?:\/\/[^\s<>()[\]{}"'`|]+/g;

function inlineText(nodes: Inline[]): string {
  let out = "";
  for (const n of nodes) {
    if (n.t === "text" || n.t === "code") out += n.v;
    else if (n.t === "em" || n.t === "strong" || n.t === "del" || n.t === "link") out += inlineText(n.c);
    else if (n.t === "image") out += n.alt;
  }
  return out;
}

type RawLink = { href: string; label: string };

function walkInline(nodes: Inline[], out: RawLink[]): void {
  for (const n of nodes) {
    if (n.t === "link") out.push({ href: n.href, label: inlineText(n.c).replace(/\s+/g, " ").trim() });
    else if (n.t === "text") {
      for (const m of n.v.matchAll(BARE_URL)) out.push({ href: m[0].replace(/[.,;:!?*_]+$/, ""), label: "" });
    } else if (n.t === "em" || n.t === "strong" || n.t === "del") walkInline(n.c, out);
  }
}

function walkBlocks(blocks: Block[], out: RawLink[]): void {
  for (const b of blocks) {
    if (b.t === "heading" || b.t === "paragraph") walkInline(b.c, out);
    else if (b.t === "blockquote") walkBlocks(b.c, out);
    else if (b.t === "list") for (const item of b.items) walkBlocks(item.c, out);
    else if (b.t === "table") {
      for (const cell of b.head) walkInline(cell, out);
      for (const row of b.rows) for (const cell of row) walkInline(cell, out);
    }
    // Code blocks are quoted text, not links.
  }
}

/** Markdown links and bare http(s) URLs in a document, in document order (code excluded). */
export function rawLinks(markdown: string): RawLink[] {
  const out: RawLink[] = [];
  walkBlocks(parseMarkdown(markdown), out);
  return out;
}

function resolveRelative(href: string, sourcePath: string): string | null {
  const hash = href.indexOf("#");
  const query = href.indexOf("?");
  const cut = [hash, query].filter((i) => i >= 0);
  const raw = cut.length === 0 ? href : href.slice(0, Math.min(...cut));
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return null; }
  if (decoded === "" || decoded.includes("\\")) return null;
  const parts = sourcePath.split("/").slice(0, -1).filter((p) => p !== "");
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null; // would leave the task folder
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  const path = parts.join("/");
  return isSafeRelativePath(path) ? path : null;
}

const shorten = (text: string, max = 72): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** A link's type, target and fallback label, or null when it does not resolve (FQ ResourceLocator). */
export function resolveEvidenceLink(href: string, sourcePath: string): { type: LinkType; target: LinkTarget; key: string; fallback: string } | null {
  const url = href.trim();
  if (url === "" || url.startsWith("#")) return null;
  for (let k = 0; k < url.length; k += 1) {
    const code = url.charCodeAt(k);
    if (code < 0x20 || code === 0x7f) return null;
  }
  if (/^https?:\/\//i.test(url)) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return null; }
    if (parsed.username !== "" || parsed.password !== "" || parsed.hostname === "") return null;
    const href = parsed.href;
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    const segs = parsed.pathname.split("/").filter((s) => s !== "");
    const target: LinkTarget = { kind: "web", url: href };
    if (host === "github.com" && segs.length >= 2) {
      const repo = `${segs[0]}/${segs[1]}`;
      if ((segs[2] === "pull" || segs[2] === "pulls") && /^\d+$/.test(segs[3] ?? "")) return { type: "pr", target, key: href, fallback: `${repo} #${segs[3]}` };
      if (segs[2] === "commit" && segs[3] !== undefined) return { type: "commit", target, key: href, fallback: `${repo} @ ${segs[3].slice(0, 8)}` };
      if (segs[2] === "issues" && /^\d+$/.test(segs[3] ?? "")) return { type: "issue", target, key: href, fallback: `${repo} issue #${segs[3]}` };
      return { type: "github", target, key: href, fallback: shorten(`github.com/${segs.join("/")}`) };
    }
    const docs = /^(docs|developer|learn|devdocs)\./.test(host) || host.endsWith(".readthedocs.io") || host === "developer.mozilla.org"
      || segs.some((s) => s === "docs" || s === "documentation" || s === "reference" || s === "manual");
    return { type: docs ? "docs" : "web", target, key: href, fallback: shorten(`${host}${parsed.pathname === "/" ? "" : parsed.pathname}`) };
  }
  if (/^file:\/\//i.test(url) || /^vscode:\/\/file\//i.test(url)) {
    let path: string;
    try { path = decodeURIComponent(new URL(url).pathname); } catch { return null; }
    if (!path.startsWith("/")) return null;
    return { type: "path", target: { kind: "path", path }, key: `path:${path}`, fallback: path.split("/").filter(Boolean).at(-1) ?? path };
  }
  if (url.startsWith("//")) return null; // protocol-relative: a web host, not a path
  if (url.startsWith("/") || url.startsWith("~/")) {
    const path = url.split("#")[0]!;
    return { type: "path", target: { kind: "path", path }, key: `path:${path}`, fallback: path.split("/").filter(Boolean).at(-1) ?? path };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return null; // mailto:, javascript:, data:
  const path = resolveRelative(url, sourcePath);
  if (path === null) return null;
  return { type: "file", target: { kind: "file", path }, key: `file:${path}`, fallback: path.split("/").at(-1) ?? path };
}

/**
 * The Links section: every resolvable link in `documents` (path → Markdown text), sources in
 * LINK_SOURCES order. One link per URL, the first label wins (FQ addTicketLink); a link to one of
 * `listedPaths` (the task documents shown above) is not repeated (FQ evidenceLinks and data.md).
 */
export function evidenceLinks(documents: ReadonlyMap<string, string>, listedPaths: Iterable<string> = []): EvidenceLink[] {
  const listed = new Set(listedPaths);
  const seen = new Set<string>();
  const out: EvidenceLink[] = [];
  const sources = [...LINK_SOURCES.filter((s) => documents.has(s)), ...[...documents.keys()].filter((s) => !(LINK_SOURCES as readonly string[]).includes(s)).sort(byName)];
  for (const source of sources) {
    for (const raw of rawLinks(documents.get(source) ?? "")) {
      const resolved = resolveEvidenceLink(raw.href, source);
      if (resolved === null || seen.has(resolved.key)) continue;
      if (resolved.target.kind === "file" && (listed.has(resolved.target.path) || resolved.target.path === source)) continue;
      seen.add(resolved.key);
      const label = raw.label !== "" && raw.label !== raw.href.trim() ? shorten(raw.label, 120) : resolved.fallback;
      const url = resolved.target.kind === "web" ? resolved.target.url : resolved.target.path;
      out.push({ kind: "link", label, url, type: resolved.type, target: resolved.target, source, section: "links" });
    }
  }
  return out;
}

// ---------------------------------------------------------------- sections

/** The Evidence tab's sections in SECTION_ORDER; empty sections are left out. */
export function evidenceSections(rootEntries: FileEntry[], evidenceEntries: FileEntry[], documents: ReadonlyMap<string, string> = new Map(), depth = EVIDENCE_DEPTH): EvidenceSection[] {
  const docs = taskDocuments(rootEntries);
  const items: EvidenceItem[] = [...docs, ...evidenceLinks(documents, docs.map((d) => d.path)), ...evidenceFiles(evidenceEntries, depth)];
  const sections: EvidenceSection[] = [];
  for (const id of SECTION_ORDER) {
    const inSection = items.filter((item) => item.section === id);
    if (inSection.length > 0) sections.push({ id, label: SECTION_LABELS[id], items: inSection });
  }
  return sections;
}

/**
 * KAI-179: lines a task document holds before anyone writes in it: blanks, headings, empty
 * `- **What:**` style labels, the placement agent's "Not recorded yet.", and the agent-log seed's
 * description line (packages/context/src/files/layout.ts seeds; core-agents/plan.ts).
 */
const SEED_LINES: readonly RegExp[] = [
  /^$/, /^#{1,6}\s/, /^- \*\*[^*]+:\*\*\s*(Not recorded yet\.)?$/, /^Not recorded yet\.$/,
  /^Append-only decisions, configuration, progress, and evidence\.$/,
];

/** KAI-179: true when a task document's text is only its seed: nothing a person or agent wrote. */
export function isSeedText(text: string): boolean {
  return text.split(/\r\n?|\n/).every((line) => SEED_LINES.some((re) => re.test(line.trim())));
}

/**
 * KAI-179: whether the task folder holds only what Kairos seeds at task creation: plan.md,
 * data.md and agent-log.md, each empty or still its seed text, and no evidence. A task a planning
 * agent created without writing its plan looks like this. False for an empty listing (that case
 * says "No files"), and for a document whose text was not read.
 */
export function contextUnwritten(sections: readonly EvidenceSection[], documents: ReadonlyMap<string, string>): boolean {
  const items = sections.flatMap((s) => s.items);
  return items.length > 0 && items.every((item) => item.kind === "file" && item.section === "task"
    && (LEAD_DOCUMENTS as readonly string[]).includes(item.path)
    && (item.size === 0 || (documents.has(item.path) && isSeedText(documents.get(item.path)!))));
}

export function formatBytes(size: number | null): string {
  if (size === null) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
