// KAI-091 Lane 5 (M17 conflict UX, the maintainer's decision C): a line-based
// three-way merge. base is the text the editor last read from disk, mine is
// the buffer, theirs is the disk now. Non-overlapping edits merge; edits that
// overlap or touch (adjacent lines, or insertions at the same point) are a
// conflict unless both sides made the identical change. Touching edits count
// as overlapping on purpose: the merge must never silently interleave two
// writers' changes to neighbouring lines.

/** A run of differing lines: a[aStart, aEnd) became b[bStart, bEnd). */
export type Hunk = { aStart: number; aEnd: number; bStart: number; bEnd: number };

export type MergeResult =
  | { clean: true; text: string }
  | { clean: false; conflicts: number; reason: "overlap" | "too_large" };

/**
 * Edit distance budget for one diff; past it the merge gives up and reports a
 * conflict. The backtrack trace grows with D squared (about 16 MB at 2,000).
 */
export const MAX_EDIT_DISTANCE = 2_000;
/** View updates past this distance replace the document instead (cheap, loses only the cursor). */
export const VIEW_EDIT_DISTANCE = 1_000;

/** Lines hash to small integers so the diff compares numbers, not strings. */
function intern(lines: string[], table: Map<string, number>): Int32Array {
  const out = new Int32Array(lines.length);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    let id = table.get(line);
    if (id === undefined) {
      id = table.size;
      table.set(line, id);
    }
    out[i] = id;
  }
  return out;
}

/**
 * Myers' O(ND) diff over interned lines, after trimming the common prefix and
 * suffix. Returns the differing runs in order, or null when the edit distance
 * exceeds maxD.
 */
export function diffSequences(a: ArrayLike<number>, b: ArrayLike<number>, maxD = MAX_EDIT_DISTANCE): Hunk[] | null {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start += 1;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0) return [{ aStart: start, aEnd: endA, bStart: start, bEnd: endB }];

  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  outer: for (let d = 0; d <= Math.min(max, maxD); d += 1) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break outer;
      }
    }
  }
  if (found < 0) return null;

  // Backtrack: collect matched (x, y) diagonal steps from the end.
  const matches: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 0; d -= 1) {
    const snap = trace[d]!;
    const at = (k: number) => snap[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      matches.push([x, y]);
    }
    x = prevX;
    y = prevY;
  }
  matches.reverse();

  const hunks: Hunk[] = [];
  let ai = 0;
  let bi = 0;
  for (const [mx, my] of [...matches, [n, m] as [number, number]]) {
    if (mx > ai || my > bi) hunks.push({ aStart: start + ai, aEnd: start + mx, bStart: start + bi, bEnd: start + my });
    ai = mx + 1;
    bi = my + 1;
  }
  return hunks;
}

/** Line hunks between two texts (split on "\n"), or null past the edit budget. */
export function diffLines(a: string, b: string, maxD = MAX_EDIT_DISTANCE): Hunk[] | null {
  const table = new Map<string, number>();
  return diffSequences(intern(a.split("\n"), table), intern(b.split("\n"), table), maxD);
}

type SideHunk = { s: number; e: number; lines: string[]; side: 0 | 1 };

function sideHunks(base: string[], other: string[], hunks: Hunk[], side: 0 | 1): SideHunk[] {
  return hunks.map((h) => ({ s: h.aStart, e: h.aEnd, lines: other.slice(h.bStart, h.bEnd), side }));
}

/** base[s, e) with one side's hunks (all inside the range) applied. */
function applyWithin(base: string[], s: number, e: number, hunks: SideHunk[]): string[] {
  const out: string[] = [];
  let at = s;
  for (const h of hunks) {
    out.push(...base.slice(at, h.s), ...h.lines);
    at = h.e;
  }
  out.push(...base.slice(at, e));
  return out;
}

const sameLines = (a: string[], b: string[]) => a.length === b.length && a.every((line, i) => line === b[i]);

export function merge3(base: string, mine: string, theirs: string, maxD = MAX_EDIT_DISTANCE): MergeResult {
  if (mine === theirs) return { clean: true, text: mine };
  if (base === theirs) return { clean: true, text: mine };
  if (base === mine) return { clean: true, text: theirs };
  const table = new Map<string, number>();
  const baseLines = base.split("\n");
  const mineLines = mine.split("\n");
  const theirLines = theirs.split("\n");
  const b = intern(baseLines, table);
  const mh = diffSequences(b, intern(mineLines, table), maxD);
  const th = diffSequences(b, intern(theirLines, table), maxD);
  if (mh === null || th === null) return { clean: false, conflicts: 1, reason: "too_large" };

  const all = [...sideHunks(baseLines, mineLines, mh, 0), ...sideHunks(baseLines, theirLines, th, 1)].sort((x, y) => x.s - y.s || x.e - y.e || x.side - y.side);
  const out: string[] = [];
  let at = 0;
  let conflicts = 0;
  let i = 0;
  while (i < all.length) {
    const group = [all[i]!];
    let gs = all[i]!.s;
    let ge = all[i]!.e;
    i += 1;
    // Chain every hunk that overlaps or touches the group so far.
    while (i < all.length && all[i]!.s <= ge) {
      group.push(all[i]!);
      ge = Math.max(ge, all[i]!.e);
      i += 1;
    }
    gs = Math.min(...group.map((h) => h.s));
    out.push(...baseLines.slice(at, gs));
    const mineSide = group.filter((h) => h.side === 0);
    const theirSide = group.filter((h) => h.side === 1);
    if (theirSide.length === 0) out.push(...applyWithin(baseLines, gs, ge, mineSide));
    else if (mineSide.length === 0) out.push(...applyWithin(baseLines, gs, ge, theirSide));
    else {
      const mineText = applyWithin(baseLines, gs, ge, mineSide);
      const theirText = applyWithin(baseLines, gs, ge, theirSide);
      if (sameLines(mineText, theirText)) out.push(...mineText);
      else conflicts += 1;
    }
    at = ge;
  }
  if (conflicts > 0) return { clean: false, conflicts, reason: "overlap" };
  out.push(...baseLines.slice(at));
  return { clean: true, text: out.join("\n") };
}

/** Character-offset edits that turn `from` into `to`, line-aligned (for CodeMirror changes that keep the cursor). */
export function textEdits(from: string, to: string): Array<{ from: number; to: number; insert: string }> {
  if (from === to) return [];
  const a = from.split("\n");
  const b = to.split("\n");
  const hunks = diffLines(from, to, VIEW_EDIT_DISTANCE);
  if (hunks === null) return [{ from: 0, to: from.length, insert: to }];
  // Line start offsets in `from`.
  const starts = new Array<number>(a.length + 1);
  starts[0] = 0;
  for (let i = 0; i < a.length; i += 1) starts[i + 1] = starts[i]! + a[i]!.length + 1;
  const edits: Array<{ from: number; to: number; insert: string }> = [];
  for (const h of hunks) {
    const lines = b.slice(h.bStart, h.bEnd);
    if (h.aEnd < a.length) {
      // Replace whole lines including their newlines.
      edits.push({ from: starts[h.aStart]!, to: starts[h.aEnd]!, insert: lines.map((l) => `${l}\n`).join("") });
    } else if (h.aStart < a.length) {
      // The run reaches the last line, which has no trailing newline.
      const fromPos = h.aStart === 0 ? 0 : starts[h.aStart]! - 1;
      const prefix = h.aStart === 0 ? "" : "\n";
      edits.push({ from: fromPos, to: from.length, insert: lines.length === 0 ? "" : prefix + lines.join("\n") });
    } else {
      edits.push({ from: from.length, to: from.length, insert: lines.map((l) => `\n${l}`).join("") });
    }
  }
  return edits;
}
