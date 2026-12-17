// M18 Markdown parser (KAI-091 Lane 4): dependency-free, CommonMark/GFM
// subset (headings, paragraphs, emphasis, strikethrough, inline and fenced
// code, nested and task lists, tables, blockquotes, links, images, rules).
// It produces a plain AST; Markdown.tsx renders it as React elements, so raw
// HTML in a document is always text (React escapes it) and the renderer never
// emits href, src, or event attributes from document content.
// Known gaps, by choice: raw HTML blocks render as text, footnotes and
// definition lists are not parsed, and emphasis uses a simplified delimiter
// rule (closest closer of the same run length).

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "em"; c: Inline[] }
  | { t: "strong"; c: Inline[] }
  | { t: "del"; c: Inline[] }
  | { t: "link"; href: string; title: string | null; c: Inline[] }
  | { t: "image"; src: string; alt: string }
  | { t: "br" };

export type Align = "left" | "center" | "right" | null;
export type ListItem = { task: boolean | null; c: Block[] };
export type Block =
  | { t: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; c: Inline[]; slug: string }
  | { t: "paragraph"; c: Inline[] }
  | { t: "code"; lang: string; v: string }
  | { t: "blockquote"; c: Block[] }
  | { t: "list"; ordered: boolean; start: number; tight: boolean; items: ListItem[] }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { t: "hr" };

type Ref = { href: string; title: string | null };
type Refs = Map<string, Ref>;

// Raw blocks hold unparsed inline text until every reference definition in
// the document is known (a definition may follow its use).
type RawBlock =
  | { t: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; raw: string }
  | { t: "paragraph"; raw: string }
  | { t: "code"; lang: string; v: string }
  | { t: "blockquote"; c: RawBlock[] }
  | { t: "list"; ordered: boolean; start: number; tight: boolean; items: { task: boolean | null; c: RawBlock[] }[] }
  | { t: "table"; align: Align[]; head: string[]; rows: string[][] }
  | { t: "hr" };

const MAX_DEPTH = 24;

/**
 * Parser work meter (KAI-091 review): inline loops count every iteration;
 * block helpers and anchored regex tests count the length they scan. Tests
 * assert the total grows linearly with input, which catches a superlinear
 * blowup without timing anything.
 */
const meter = { steps: 0 };

const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const ATX = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/;
const QUOTE = /^ {0,3}> ?/;
const LIST = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const INDENTED = /^(?: {4}|\t)/;


// Hand-written line tests: the regex forms of these had overlapping [ \t]*
// runs that backtrack quadratically on long whitespace (review of 260f463).
const isSpTab = (c: string | undefined): boolean => c === " " || c === "\t";

function trimEndSpTab(s: string): string {
  let k = s.length;
  while (k > 0 && isSpTab(s[k - 1])) { k -= 1; meter.steps += 1; }
  return s.slice(0, k);
}

/** A thematic break: up to 3 spaces, then 3+ of one of - * _ with only spaces or tabs between. */
function isThematicBreak(line: string): boolean {
  meter.steps += line.length + 1;
  let i = 0;
  while (line[i] === " ") i += 1;
  if (i > 3) return false;
  const c = line[i];
  if (c !== "-" && c !== "*" && c !== "_") return false;
  let count = 0;
  for (; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === c) count += 1;
    else if (!isSpTab(ch)) return false;
  }
  return count >= 3;
}

/** A GFM table delimiter row: cells of :?-+:? separated by pipes. */
function isDelimiterRow(line: string): boolean {
  meter.steps += 3 * line.length + 1; // trim, split, one anchored regex per cell
  let i = 0;
  while (line[i] === " ") i += 1;
  if (i > 3) return false;
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  if (t === "") return false;
  for (const cell of t.split("|")) if (!/^:?-+:?$/.test(cell.trim())) return false;
  return true;
}

/** ATX heading text without its optional closing hashes. */
function atxText(rest: string): string {
  meter.steps += 2 * rest.length + 1;
  const t = rest.trim();
  let k = t.length;
  while (k > 0 && t[k - 1] === "#") k -= 1;
  if (k === 0) return "";
  if (k < t.length && isSpTab(t[k - 1])) return trimEndSpTab(t.slice(0, k)).trim();
  return t;
}

/** A link reference definition line: [label]: dest "title". */
function parseRefDef(line: string): { label: string; href: string; title: string | null } | null {
  meter.steps += 2 * line.length + 1;
  let i = 0;
  while (line[i] === " ") i += 1;
  if (i > 3 || line[i] !== "[") return null;
  const close = line.indexOf("]", i + 1);
  if (close < 0 || line[close + 1] !== ":") return null;
  const label = line.slice(i + 1, close);
  if (label.length < 1 || label.length > 999) return null;
  let j = close + 2;
  while (isSpTab(line[j])) j += 1;
  if (line[j] === "<") j += 1;
  const start = j;
  while (j < line.length && line[j] !== ">" && !/\s/.test(line[j]!)) j += 1;
  const href = line.slice(start, j);
  if (line[j] === ">") j += 1;
  let k = j;
  while (isSpTab(line[k])) k += 1;
  if (k === line.length) return { label, href, title: null };
  if (k === j) return null;
  const open = line[k];
  if (open !== "\"" && open !== "'" && open !== "(") return null;
  const end = line.indexOf(open === "(" ? ")" : open, k + 1);
  if (end < 0) return null;
  for (let r = end + 1; r < line.length; r += 1) if (!isSpTab(line[r])) return null;
  return { label, href, title: line.slice(k + 1, end) };
}

const isBlank = (line: string): boolean => { meter.steps += line.length + 1; return line.trim() === ""; };
const indentOf = (line: string): number => { meter.steps += line.length + 1; return line.length - line.trimStart().length; };

export function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  let inCode = 0;
  meter.steps += line.length + 1;
  for (let i = 0; i < s.length; i += 1) {
    meter.steps += 1;
    const ch = s[i]!;
    if (ch === "\\" && s[i + 1] === "|") { cell += "|"; i += 1; continue; }
    if (ch === "`") {
      let n = 0;
      while (s[i + n] === "`") n += 1;
      inCode = inCode === 0 ? n : inCode === n ? 0 : inCode;
      cell += "`".repeat(n);
      i += n - 1;
      continue;
    }
    if (ch === "|" && inCode === 0) { cells.push(cell.trim()); cell = ""; continue; }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

function isTableStart(lines: string[], i: number): boolean {
  const head = lines[i];
  const delim = lines[i + 1];
  if (head === undefined || delim === undefined || !head.includes("|") || !isDelimiterRow(delim) || !delim.includes("-")) return false;
  return splitRow(head).length === splitRow(delim).length;
}

/** True when a line starts a block that interrupts a paragraph. */
function interrupts(lines: string[], i: number): boolean {
  const line = lines[i]!;
  meter.steps += 5 * (line.length + 1); // five anchored regex tests
  if (FENCE.test(line) || ATX.test(line) || isThematicBreak(line) || QUOTE.test(line)) return true;
  const m = LIST.exec(line);
  if (m !== null) {
    const ordered = /\d/.test(m[2]!);
    // CommonMark: an empty item, or an ordered list not starting at 1, cannot interrupt a paragraph.
    if (m[4]!.trim() !== "" && (!ordered || parseInt(m[2]!, 10) === 1)) return true;
  }
  return isTableStart(lines, i);
}

function parseBlocks(lines: string[], refs: Refs, depth: number): RawBlock[] {
  const out: RawBlock[] = [];
  if (depth > MAX_DEPTH) {
    const text = lines.join("\n").trim();
    if (text !== "") out.push({ t: "paragraph", raw: text });
    return out;
  }
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    meter.steps += 6 * (line.length + 1); // the dispatch's anchored regex tests
    if (isBlank(line)) { i += 1; continue; }

    const fence = FENCE.exec(line);
    if (fence !== null && !(fence[2]![0] === "`" && fence[3]!.includes("`"))) {
      const indent = fence[1]!.length;
      const marker = fence[2]!;
      const body: string[] = [];
      i += 1;
      while (i < lines.length) {
        const l = lines[i]!;
        meter.steps += 2 * (l.length + 1); // closing-fence regex and the copy
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(l);
        if (close !== null && close[1]![0] === marker[0] && close[1]!.length >= marker.length) { i += 1; break; }
        body.push(l.slice(Math.min(indent, indentOf(l))));
        i += 1;
      }
      out.push({ t: "code", lang: fence[3]!.trim().split(/\s+/)[0] ?? "", v: body.join("\n") });
      continue;
    }

    const atx = ATX.exec(line);
    if (atx !== null) {
      const raw = atxText(atx[2]!);
      out.push({ t: "heading", level: atx[1]!.length as 1 | 2 | 3 | 4 | 5 | 6, raw });
      i += 1;
      continue;
    }

    if (isThematicBreak(line)) { out.push({ t: "hr" }); i += 1; continue; }

    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        if (QUOTE.test(l)) inner.push(l.replace(QUOTE, ""));
        else if (!isBlank(l) && inner.length > 0 && !isBlank(inner[inner.length - 1]!) && !interrupts(lines, i)) inner.push(l); // lazy continuation
        else break;
        i += 1;
      }
      out.push({ t: "blockquote", c: parseBlocks(inner, refs, depth + 1) });
      continue;
    }

    const list = LIST.exec(line);
    if (list !== null) {
      i = parseList(lines, i, refs, depth, out);
      continue;
    }

    if (INDENTED.test(line)) {
      const body: string[] = [];
      while (i < lines.length && (INDENTED.test(lines[i]!) || isBlank(lines[i]!))) {
        body.push(lines[i]!.replace(INDENTED, ""));
        i += 1;
      }
      while (body.length > 0 && isBlank(body[body.length - 1]!)) body.pop();
      out.push({ t: "code", lang: "", v: body.join("\n") });
      continue;
    }

    const def = parseRefDef(line);
    if (def !== null) {
      const label = normalizeLabel(def.label);
      if (label !== "" && !refs.has(label)) refs.set(label, { href: def.href, title: def.title });
      i += 1;
      continue;
    }

    if (isTableStart(lines, i)) {
      const head = splitRow(line);
      const align: Align[] = splitRow(lines[i + 1]!).map((cell) => {
        const left = cell.startsWith(":");
        const right = cell.endsWith(":");
        return left && right ? "center" : right ? "right" : left ? "left" : null;
      });
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]!) && !interrupts(lines, i)) {
        const cells = splitRow(lines[i]!);
        rows.push(head.map((_, k) => cells[k] ?? ""));
        i += 1;
      }
      out.push({ t: "table", align, head, rows });
      continue;
    }

    // Paragraph, possibly closed by a setext underline.
    const para: string[] = [line.trimStart()];
    i += 1;
    let setext: 1 | 2 | null = null;
    while (i < lines.length && !isBlank(lines[i]!)) {
      const s = SETEXT.exec(lines[i]!);
      if (s !== null) { setext = s[1]![0] === "=" ? 1 : 2; i += 1; break; }
      if (interrupts(lines, i)) break;
      para.push(lines[i]!.replace(/^[ \t]+/, ""));
      i += 1;
    }
    const raw = para.join("\n");
    out.push(setext !== null ? { t: "heading", level: setext, raw: raw.trim() } : { t: "paragraph", raw: trimEndSpTab(raw) });
  }
  return out;
}

/** Parses one list starting at lines[start]; returns the index after it. */
function parseList(lines: string[], start: number, refs: Refs, depth: number, out: RawBlock[]): number {
  const first = LIST.exec(lines[start]!)!;
  const ordered = /\d/.test(first[2]!);
  const kindOf = (marker: string): string => (ordered ? marker.slice(-1) : marker);
  const kind = kindOf(first[2]!);
  const items: { task: boolean | null; c: RawBlock[] }[] = [];
  let tight = true;
  let i = start;
  while (i < lines.length) {
    meter.steps += 2 * (lines[i]!.length + 1); // list-marker regexes
    const m = LIST.exec(lines[i]!);
    if (m === null || /\d/.test(m[2]!) !== ordered || kindOf(m[2]!) !== kind || isThematicBreak(lines[i]!)) break;
    const markerEnd = m[1]!.length + m[2]!.length;
    const spaces = m[3]!.length;
    const content = m[4]!;
    const column = content === "" || spaces > 4 ? markerEnd + 1 : markerEnd + spaces;
    const body: string[] = [spaces > 4 ? " ".repeat(spaces - 1) + content : content];
    i += 1;
    let sawBlank = false;
    let innerBlank = false;
    while (i < lines.length) {
      const l = lines[i]!;
      meter.steps += l.length + 1; // the copy into the item body
      if (isBlank(l)) {
        let j = i + 1;
        while (j < lines.length && isBlank(lines[j]!)) j += 1;
        if (j < lines.length && indentOf(lines[j]!) >= column) {
          for (; i < j; i += 1) body.push("");
          innerBlank = true;
          continue;
        }
        sawBlank = true;
        i = j;
        break;
      }
      if (indentOf(l) >= column) { body.push(l.slice(column)); i += 1; continue; }
      if (!isBlank(body[body.length - 1] ?? "") && !interrupts(lines, i) && !LIST.test(l)) { body.push(l.trimStart()); i += 1; continue; }
      break;
    }
    let task: boolean | null = null;
    const taskMatch = /^\[([ xX])\](?:[ \t]+|$)/.exec(body[0]!);
    if (taskMatch !== null) {
      task = taskMatch[1] !== " ";
      body[0] = body[0]!.slice(taskMatch[0].length);
    }
    const blocks = parseBlocks(body, refs, depth + 1);
    if (innerBlank && blocks.length > 1) tight = false;
    items.push({ task, c: blocks });
    if (sawBlank) {
      const next = i < lines.length ? LIST.exec(lines[i]!) : null;
      if (next !== null && /\d/.test(next[2]!) === ordered && kindOf(next[2]!) === kind && !isThematicBreak(lines[i]!)) tight = false;
      else break;
    }
  }
  out.push({ t: "list", ordered, start: ordered ? parseInt(first[2]!, 10) : 1, tight, items });
  return i;
}

// Inline parsing -------------------------------------------------------------

const PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", copy: "©", mdash: "—", ndash: "–", hellip: "…", rarr: "→", larr: "←" };

/** Decodes common entities to characters; React escapes them again on output. */
export function decodeEntities(text: string): string {
  meter.steps += text.length + 1;
  return text.replace(/&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
      return String.fromCodePoint(code);
    }
    return NAMED[body] ?? whole;
  });
}

const isSpace = (ch: string | undefined): boolean => ch === undefined || /\s/.test(ch);
const isAlnum = (ch: string | undefined): boolean => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

function runLength(s: string, i: number, ch: string): number {
  let n = 0;
  while (s[i + n] === ch) { n += 1; meter.steps += 1; }
  return n;
}

/** Inline work budget: every parseInline call spends its input length, every destination scan its length. */
export type InlineBudget = { left: number };
/** Link destinations and titles longer than this are not links (bounds each attempt). */
const MAX_DESTINATION = 2_048;

const isWs = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n";

/** Parses "(dest "title")" at i (s[i] === "("); returns the link and the index after ')'. Bounded by MAX_DESTINATION. */
function inlineDestination(s: string, i: number, budget: InlineBudget): { href: string; title: string | null; end: number } | null {
  const limit = Math.min(s.length, i + 1 + 2 * MAX_DESTINATION);
  let j = i + 1;
  while (j < limit && isWs(s[j])) { j += 1; meter.steps += 1; }
  let href = "";
  if (s[j] === "<") {
    let close = -1;
    for (let k = j + 1; k < limit; k += 1) {
      meter.steps += 1;
      const c = s[k];
      if (c === "\n" || c === "<") break;
      if (c === ">") { close = k; break; }
    }
    budget.left -= (close < 0 ? limit : close) - j;
    if (close < 0) return null;
    href = s.slice(j + 1, close);
    j = close + 1;
  } else {
    let parens = 0;
    let start = j;
    const end = Math.min(limit, j + MAX_DESTINATION);
    while (j < end) {
      meter.steps += 1;
      const ch = s[j]!;
      if (ch === "\\" && j + 1 < s.length && PUNCT.test(s[j + 1]!)) { href += s.slice(start, j) + s[j + 1]; j += 2; start = j; continue; }
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") break;
      if (ch === "(") parens += 1;
      if (ch === ")") { if (parens === 0) break; parens -= 1; }
      j += 1;
    }
    budget.left -= j - i;
    if (j >= end && end < s.length) return null; // destination too long
    href += s.slice(start, j);
  }
  while (j < limit && isWs(s[j])) { j += 1; meter.steps += 1; }
  let title: string | null = null;
  const open = s[j];
  if (open === "\"" || open === "'" || open === "(") {
    const closeCh = open === "(" ? ")" : open;
    let close = -1;
    const end = Math.min(s.length, j + 1 + MAX_DESTINATION);
    for (let k = j + 1; k < end; k += 1) { meter.steps += 1; if (s[k] === closeCh) { close = k; break; } }
    budget.left -= (close < 0 ? end : close) - j;
    if (close < 0) return null;
    title = s.slice(j + 1, close);
    j = close + 1;
    while (j < s.length && isWs(s[j])) { j += 1; meter.steps += 1; }
  }
  if (s[j] !== ")") return null;
  return { href, title, end: j + 1 };
}

/**
 * One linear pass over an inline string: code span ends, bracket pairs (a
 * stack, so nesting costs nothing extra), inline link ends, and the emphasis
 * closer candidates per delimiter and run length. Parsing then looks closers
 * up by binary search instead of rescanning (the old per-opener rescan was
 * cubic on adversarial input).
 */
type InlineIndex = {
  codeEnd: Map<number, number>;
  bracketClose: Map<number, number>;
  linkEnd: Map<number, { href: string; title: string | null; end: number } | null>;
  closers: Map<string, number[]>;
};

function indexInline(s: string, budget: InlineBudget): InlineIndex {
  budget.left -= s.length;
  // Code spans: each backtick run closes at the next run of equal length.
  const codeEnd = new Map<number, number>();
  const runs: [number, number][] = [];
  for (let i = 0; i < s.length; i += 1) {
    meter.steps += 1;
    if (s[i] !== "`") continue;
    let n = 1;
    while (s[i + n] === "`") n += 1;
    runs.push([i, n]);
    i += n - 1;
  }
  const nextOfLen = new Map<number, number>();
  for (let r = runs.length - 1; r >= 0; r -= 1) {
    meter.steps += 1;
    const [pos, n] = runs[r]!;
    const closer = nextOfLen.get(n);
    if (closer !== undefined) codeEnd.set(pos, closer + n);
    nextOfLen.set(n, pos);
  }
  // Brackets: a stack, skipping escapes and code spans.
  const bracketClose = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < s.length; i += 1) {
    meter.steps += 1;
    const c = s[i];
    if (c === "\\") { i += 1; continue; }
    if (c === "`") {
      const end = codeEnd.get(i);
      if (end !== undefined) { i = end - 1; continue; }
      while (s[i + 1] === "`") { i += 1; meter.steps += 1; }
      continue;
    }
    if (c === "[") stack.push(i);
    else if (c === "]" && stack.length > 0) bracketClose.set(stack.pop()!, i);
  }
  // Emphasis closer candidates outside escapes, code spans, and inline links.
  const linkEnd = new Map<number, { href: string; title: string | null; end: number } | null>();
  const closers = new Map<string, number[]>();
  for (let i = 0; i < s.length; i += 1) {
    meter.steps += 1;
    const c = s[i]!;
    if (c === "\\") { i += 1; continue; }
    if (c === "`") {
      const end = codeEnd.get(i);
      if (end !== undefined) { i = end - 1; continue; }
      while (s[i + 1] === "`") { i += 1; meter.steps += 1; }
      continue;
    }
    if (c === "[") {
      const close = bracketClose.get(i);
      if (close !== undefined && s[close + 1] === "(" && budget.left > 0) {
        const d = inlineDestination(s, close + 1, budget);
        linkEnd.set(i, d);
        if (d !== null) { i = d.end - 1; continue; }
      }
      continue;
    }
    if (c === "*" || c === "_" || c === "~") {
      let n = 1;
      while (s[i + n] === c) { n += 1; meter.steps += 1; }
      if (!isSpace(s[i - 1]) && (c !== "_" || !isAlnum(s[i + n]))) {
        const key = `${c}${n}`;
        const list = closers.get(key);
        if (list === undefined) closers.set(key, [i]); else list.push(i);
      }
      i += n - 1;
    }
  }
  return { codeEnd, bracketClose, linkEnd, closers };
}

/** The first closer run of exactly `len` `ch`s at or after `from`, or -1. */
function findCloser(index: InlineIndex, from: number, ch: string, len: number): number {
  const list = index.closers.get(`${ch}${len}`);
  if (list === undefined) return -1;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    meter.steps += 1;
    const mid = (lo + hi) >> 1;
    if (list[mid]! < from) lo = mid + 1; else hi = mid;
  }
  return lo < list.length ? list[lo]! : -1;
}

const AUTOLINK = /<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*)>/y;
const AUTOMAIL = /<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/y;

function plain(nodes: Inline[]): string {
  return nodes.map((n) => (n.t === "text" || n.t === "code" ? n.v : n.t === "image" ? n.alt : n.t === "br" ? " " : n.t === "link" || n.t === "em" || n.t === "strong" || n.t === "del" ? plain(n.c) : "")).join("");
}

/** Default per-call budget for direct parseInline use; parseMarkdown shares one per document. */
export function inlineBudget(sourceLength: number): InlineBudget {
  // Proportional, so adversarial work is bounded per character at every size;
  // ordinary documents spend about 15 steps per character.
  return { left: 40 * sourceLength + 20_000 };
}

export function parseInline(s: string, refs: Refs = new Map(), depth = 0, budget: InlineBudget = inlineBudget(s.length)): Inline[] {
  // Past the nesting cap or the work budget, the rest of the text stays plain.
  if (depth > MAX_DEPTH || budget.left <= 0) return s === "" ? [] : [{ t: "text", v: s }];
  const index = indexInline(s, budget);
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text !== "") { out.push({ t: "text", v: decodeEntities(text) }); text = ""; }
  };
  let i = 0;
  while (i < s.length) {
    meter.steps += 1;
    const ch = s[i]!;
    if (ch === "\\") {
      const next = s[i + 1];
      if (next === "\n") { flush(); out.push({ t: "br" }); i += 2; continue; }
      if (next !== undefined && PUNCT.test(next)) { text += next; i += 2; continue; }
      text += ch; i += 1; continue;
    }
    if (ch === "\n") {
      // Trailing spaces before a newline: two or more make a hard break.
      let k = text.length;
      while (k > 0 && text[k - 1] === " ") { k -= 1; meter.steps += 1; }
      const hard = text.length - k >= 2;
      text = text.slice(0, k);
      if (hard) { flush(); out.push({ t: "br" }); } else text += " ";
      i += 1;
      continue;
    }
    if (ch === "`") {
      const n = runLength(s, i, "`");
      const end = index.codeEnd.get(i);
      if (end === undefined) { text += "`".repeat(n); i += n; continue; }
      let code = s.slice(i + n, end - n).replace(/\n/g, " ");
      if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") code = code.slice(1, -1);
      flush(); out.push({ t: "code", v: code }); i = end; continue;
    }
    if (ch === "[" || (ch === "!" && s[i + 1] === "[")) {
      const image = ch === "!";
      const open = image ? i + 1 : i;
      const close = index.bracketClose.get(open);
      if (close !== undefined) {
        const label = s.slice(open + 1, close);
        let target: { href: string; title: string | null; end: number } | null = null;
        if (s[close + 1] === "(") {
          target = index.linkEnd.has(open) ? index.linkEnd.get(open)! : budget.left > 0 ? inlineDestination(s, close + 1, budget) : null;
        }
        if (target === null) {
          // Reference forms: [text][label], [label][], [label].
          let refLabel = label;
          let end = close + 1;
          if (s[close + 1] === "[") {
            const c2 = index.bracketClose.get(close + 1);
            if (c2 !== undefined) { const inner = s.slice(close + 2, c2); refLabel = inner === "" ? label : inner; end = c2 + 1; }
          }
          const ref = refLabel.length <= 999 ? refs.get(normalizeLabel(refLabel)) : undefined;
          if (ref !== undefined) target = { href: ref.href, title: ref.title, end };
        }
        if (target !== null) {
          flush();
          const children = parseInline(label, refs, depth + 1, budget);
          out.push(image ? { t: "image", src: target.href, alt: plain(children) } : { t: "link", href: target.href, title: target.title, c: children });
          i = target.end;
          continue;
        }
      }
      text += ch; i += 1; continue;
    }
    if (ch === "<") {
      AUTOLINK.lastIndex = i;
      AUTOMAIL.lastIndex = i;
      const auto = AUTOLINK.exec(s) ?? AUTOMAIL.exec(s);
      if (auto !== null) {
        flush();
        const href = auto[1]!.includes(":") ? auto[1]! : `mailto:${auto[1]!}`;
        out.push({ t: "link", href, title: null, c: [{ t: "text", v: auto[1]! }] });
        i += auto[0].length;
        continue;
      }
      text += ch; i += 1; continue;
    }
    if (ch === "~" && s[i + 1] === "~" && s[i + 2] !== "~" && !isSpace(s[i + 2])) {
      const close = findCloser(index, i + 2, "~", 2);
      if (close > 0) { flush(); out.push({ t: "del", c: parseInline(s.slice(i + 2, close), refs, depth + 1, budget) }); i = close + 2; continue; }
    }
    if (ch === "*" || ch === "_") {
      const n = runLength(s, i, ch);
      const leftFlanking = !isSpace(s[i + n]) && (ch !== "_" || !isAlnum(s[i - 1]));
      let matched = false;
      if (leftFlanking) {
        for (const len of n >= 3 ? [3, 2, 1] : n === 2 ? [2, 1] : [1]) {
          const close = findCloser(index, i + n, ch, len);
          if (close < 0 || close === i + n) continue;
          // A longer opening run than its closer keeps the extra delimiters as text.
          text += ch.repeat(n - len);
          flush();
          const inner = parseInline(s.slice(i + n, close), refs, depth + 1, budget);
          out.push(len === 3 ? { t: "strong", c: [{ t: "em", c: inner }] } : len === 2 ? { t: "strong", c: inner } : { t: "em", c: inner });
          i = close + len;
          matched = true;
          break;
        }
      }
      if (!matched) { text += ch.repeat(n); i += n; }
      continue;
    }
    text += ch;
    i += 1;
  }
  flush();
  return out;
}

// Assembly ---------------------------------------------------------------------

/** GitHub-style heading slug, used for in-document #anchor links. */
export function slugify(text: string): string {
  return text.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

function resolve(blocks: RawBlock[], refs: Refs, slugs: Map<string, number>, budget: InlineBudget): Block[] {
  return blocks.map((b): Block => {
    switch (b.t) {
      case "heading": {
        const c = parseInline(b.raw, refs, 0, budget);
        const base = slugify(plain(c));
        const seen = slugs.get(base) ?? 0;
        slugs.set(base, seen + 1);
        return { t: "heading", level: b.level, c, slug: seen === 0 ? base : `${base}-${seen}` };
      }
      case "paragraph": return { t: "paragraph", c: parseInline(b.raw, refs, 0, budget) };
      case "code": return b;
      case "hr": return b;
      case "blockquote": return { t: "blockquote", c: resolve(b.c, refs, slugs, budget) };
      case "list": return { t: "list", ordered: b.ordered, start: b.start, tight: b.tight, items: b.items.map((item) => ({ task: item.task, c: resolve(item.c, refs, slugs, budget) })) };
      case "table": return { t: "table", align: b.align, head: b.head.map((cell) => parseInline(cell, refs, 0, budget)), rows: b.rows.map((row) => row.map((cell) => parseInline(cell, refs, 0, budget))) };
    }
  });
}

/** Parses a Markdown document into blocks. Never throws on any input. */
export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/^﻿/, "").replace(/\r\n?/g, "\n").replace(/\0/g, "�").split("\n");
  const refs: Refs = new Map();
  const raw = parseBlocks(lines, refs, 0);
  // One inline work budget per document: adversarial text degrades to plain text, never a frozen window.
  return resolve(raw, refs, new Map(), inlineBudget(source.length));
}

/** parseMarkdown plus the work it took (meter steps); tests assert linear growth. */
export function parseMarkdownMetered(source: string): { blocks: Block[]; steps: number } {
  const before = meter.steps;
  const blocks = parseMarkdown(source);
  return { blocks, steps: meter.steps - before };
}

export { plain as plainText };
