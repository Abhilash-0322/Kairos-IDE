// KAI-125: how the Supervise multiplexer arranges a page's panes. A layout is
// a split tree like tmux's: a leaf is one pane (a tile key: a task ID at the
// tasks level, an agent ID inside a task); a split lays its children in a row
// (left to right) or a column (top to bottom) with fractional sizes.
//
// A page either follows a preset (tmux's layouts, the maintainer 2026-12-03) and
// keeps only the pane order, or holds a custom tree the user built by
// dropping a pane on another pane's edge. Presets regenerate when panes come
// and go; a custom tree removes the pane that left and splits its largest
// pane for one that arrives, so the user's arrangement survives.
//
// Drop zones while dragging a pane (decision 2):
//   another pane's center   swap the two panes;
//   another pane's edge     split that pane, the dragged pane takes that half;
//   the view's side         the dragged pane becomes the main pane on that side;
//   the view's corner       tiled grid with the dragged pane in that corner.
// Pure: no React and no DOM, so the panel and tests share it.

export type LayoutPreset =
  | "auto"
  | "even-horizontal"
  | "even-vertical"
  | "main-horizontal"
  | "main-horizontal-mirrored"
  | "main-vertical"
  | "main-vertical-mirrored"
  | "tiled";

export const PRESETS: readonly LayoutPreset[] = [
  "auto", "even-horizontal", "even-vertical", "main-horizontal", "main-horizontal-mirrored", "main-vertical", "main-vertical-mirrored", "tiled",
];

export const PRESET_LABELS: Record<LayoutPreset, string> = {
  "auto": "Automatic",
  "even-horizontal": "Side by side",
  "even-vertical": "Stacked",
  "main-horizontal": "Main on top",
  "main-horizontal-mirrored": "Main on bottom",
  "main-vertical": "Main on left",
  "main-vertical-mirrored": "Main on right",
  "tiled": "Tiled grid",
};

export type SplitDir = "row" | "col";
export type LayoutLeaf = { leaf: string };
export type LayoutSplit = { dir: SplitDir; children: LayoutNode[]; sizes: number[] };
export type LayoutNode = LayoutLeaf | LayoutSplit;

/** A page's arrangement: a preset over an order (first is the main pane), or a custom tree. */
export type PaneLayout = { preset: LayoutPreset; order: string[] } | { preset: "custom"; tree: LayoutNode };

/** A pane's box as fractions of the multiplexer's grid (0 to 1). */
export type Rect = { x: number; y: number; w: number; h: number };

export type Edge = "left" | "right" | "top" | "bottom";
export type Corner = "top-left" | "top-right" | "bottom-left" | "bottom-right";

export type DropTarget =
  | { kind: "swap"; target: string }
  | { kind: "split"; target: string; edge: Edge }
  | { kind: "side"; side: Edge }
  | { kind: "corner"; corner: Corner }
  /** Over the dragged pane's own box, or far outside the grid: dropping changes nothing. */
  | { kind: "stay" };

/** The share a main pane takes along its axis. */
export const MAIN_SHARE = 0.5;
/** A pane's outer quarter on each side is its edge zone; the rest is its center. */
export const PANE_EDGE = 0.25;
/** Panes wider than tall split side by side; the grid is assumed this wide per unit of height. */
const ASPECT = 1.6;

export const isLeaf = (node: LayoutNode): node is LayoutLeaf => "leaf" in node;

const leaf = (id: string): LayoutLeaf => ({ leaf: id });

function split(dir: SplitDir, children: LayoutNode[], sizes?: number[]): LayoutNode {
  if (children.length === 1) return children[0]!;
  return { dir, children, sizes: sizes ?? children.map(() => 1 / children.length) };
}

/** The automatic layout for n panes: one fills, two side by side, three main on top, four or more tiled. */
export function autoPreset(n: number): Exclude<LayoutPreset, "auto"> {
  if (n <= 2) return "even-horizontal";
  if (n === 3) return "main-horizontal";
  return "tiled";
}

/**
 * Row lengths of a tiled grid, columns first (the view is wide); the last row
 * takes the remainder. Columns match KAI-124's grids for every View menu
 * limit: 2 up to four panes, 3 up to six, 4 for seven or eight, 3 by 3 for nine.
 */
export function tiledRows(n: number): number[] {
  if (n <= 0) return [];
  const cols = n <= 2 ? n : n <= 4 ? 2 : n <= 6 ? 3 : n <= 8 ? 4 : Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  return Array.from({ length: rows }, (_, i) => (i < rows - 1 ? cols : n - cols * (rows - 1)));
}

/** A preset's tree for panes in order (the first is the main pane); null for no panes. */
export function presetTree(preset: LayoutPreset, ids: readonly string[]): LayoutNode | null {
  if (ids.length === 0) return null;
  if (ids.length === 1) return leaf(ids[0]!);
  const kind = preset === "auto" ? autoPreset(ids.length) : preset;
  const leaves = ids.map(leaf);
  const [main, ...rest] = leaves;
  switch (kind) {
    case "even-horizontal": return split("row", leaves);
    case "even-vertical": return split("col", leaves);
    case "main-horizontal": return split("col", [main!, split("row", rest)], [MAIN_SHARE, 1 - MAIN_SHARE]);
    case "main-horizontal-mirrored": return split("col", [split("row", rest), main!], [1 - MAIN_SHARE, MAIN_SHARE]);
    case "main-vertical": return split("row", [main!, split("col", rest)], [MAIN_SHARE, 1 - MAIN_SHARE]);
    case "main-vertical-mirrored": return split("row", [split("col", rest), main!], [1 - MAIN_SHARE, MAIN_SHARE]);
    case "tiled": {
      const rows: LayoutNode[] = [];
      let at = 0;
      for (const length of tiledRows(ids.length)) {
        rows.push(split("row", leaves.slice(at, at + length)));
        at += length;
      }
      return split("col", rows);
    }
  }
}

/** Pane IDs in reading order (depth first). */
export function leaves(node: LayoutNode | null): string[] {
  if (node === null) return [];
  return isLeaf(node) ? [node.leaf] : node.children.flatMap(leaves);
}

/**
 * The tree tidied: a split with one child becomes that child, a child split in
 * its parent's direction merges into the parent (scaled by its size), and
 * sizes sum to 1. Every operation ends here, so equal layouts compare equal.
 */
export function normalize(node: LayoutNode): LayoutNode {
  if (isLeaf(node)) return node;
  const children: LayoutNode[] = [];
  const sizes: number[] = [];
  const total = node.sizes.reduce((sum, size) => sum + size, 0) || 1;
  node.children.forEach((raw, i) => {
    const child = normalize(raw);
    const size = (node.sizes[i] ?? 0) / total;
    if (!isLeaf(child) && child.dir === node.dir) {
      child.children.forEach((grand, j) => { children.push(grand); sizes.push(size * child.sizes[j]!); });
    } else {
      children.push(child);
      sizes.push(size);
    }
  });
  if (children.length === 1) return children[0]!;
  return { dir: node.dir, children, sizes: sizes.map((size) => round(size)) };
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6;

/** Each pane's box, as fractions of the whole grid. */
export function leafRects(node: LayoutNode | null, box: Rect = { x: 0, y: 0, w: 1, h: 1 }): Map<string, Rect> {
  const out = new Map<string, Rect>();
  const walk = (n: LayoutNode, r: Rect) => {
    if (isLeaf(n)) { out.set(n.leaf, r); return; }
    const total = n.sizes.reduce((sum, size) => sum + size, 0) || 1;
    let offset = 0;
    n.children.forEach((child, i) => {
      const share = (n.sizes[i] ?? 0) / total;
      walk(child, n.dir === "row"
        ? { x: r.x + r.w * offset, y: r.y, w: r.w * share, h: r.h }
        : { x: r.x, y: r.y + r.h * offset, w: r.w, h: r.h * share });
      offset += share;
    });
  };
  if (node !== null) walk(node, box);
  return out;
}

/** The tree with one pane taken out; null when it was the last. */
export function removeLeaf(node: LayoutNode, id: string): LayoutNode | null {
  if (isLeaf(node)) return node.leaf === id ? null : node;
  const children: LayoutNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, i) => {
    const kept = removeLeaf(child, id);
    if (kept !== null) { children.push(kept); sizes.push(node.sizes[i]!); }
  });
  if (children.length === 0) return null;
  return normalize({ dir: node.dir, children, sizes });
}

/** Replaces the leaf `target` with `make(leaf)`. */
function replaceLeaf(node: LayoutNode, target: string, make: (old: LayoutLeaf) => LayoutNode): LayoutNode {
  if (isLeaf(node)) return node.leaf === target ? make(node) : node;
  return { dir: node.dir, children: node.children.map((child) => replaceLeaf(child, target, make)), sizes: [...node.sizes] };
}

/** The tree with `id` beside `target`, taking the half of target's box on `edge`. */
export function splitBeside(node: LayoutNode, target: string, id: string, edge: Edge): LayoutNode {
  const dir: SplitDir = edge === "left" || edge === "right" ? "row" : "col";
  const first = edge === "left" || edge === "top";
  return normalize(replaceLeaf(node, target, (old) => ({ dir, children: first ? [leaf(id), old] : [old, leaf(id)], sizes: [0.5, 0.5] })));
}

/** The tree with panes `a` and `b` trading places. */
export function swapLeaves(node: LayoutNode, a: string, b: string): LayoutNode {
  if (isLeaf(node)) return node.leaf === a ? leaf(b) : node.leaf === b ? leaf(a) : node;
  return { dir: node.dir, children: node.children.map((child) => swapLeaves(child, a, b)), sizes: [...node.sizes] };
}

/** A new pane splits the largest pane: side by side when that pane is wider than tall, else below it. */
export function insertLeaf(node: LayoutNode | null, id: string): LayoutNode {
  if (node === null) return leaf(id);
  let best: string | null = null;
  let bestArea = -1;
  let bestRect: Rect | null = null;
  for (const [key, r] of leafRects(node)) {
    const area = r.w * r.h;
    if (area > bestArea + 1e-9) { best = key; bestArea = area; bestRect = r; }
  }
  if (best === null || bestRect === null) return node;
  return splitBeside(node, best, id, bestRect.w * ASPECT >= bestRect.h ? "right" : "bottom");
}

/** The default for a page nobody arranged: automatic, in queue order. */
export const autoLayout = (ids: readonly string[]): PaneLayout => ({ preset: "auto", order: [...ids] });

/**
 * The layout for the panes on the page now. A preset keeps its order for the
 * panes still here and appends new ones; a custom tree drops panes that left
 * and inserts new ones. A custom tree with no pane left falls back to automatic.
 */
export function reconcile(layout: PaneLayout | null, ids: readonly string[]): PaneLayout {
  if (layout === null) return autoLayout(ids);
  const present = new Set(ids);
  if (layout.preset !== "custom") {
    const kept = layout.order.filter((id) => present.has(id));
    const seen = new Set(kept);
    return { preset: layout.preset, order: [...kept, ...ids.filter((id) => !seen.has(id))] };
  }
  let tree: LayoutNode | null = layout.tree;
  for (const id of leaves(layout.tree)) if (!present.has(id) && tree !== null) tree = removeLeaf(tree, id);
  if (tree === null) return autoLayout(ids);
  const have = new Set(leaves(tree));
  for (const id of ids) if (!have.has(id)) tree = insertLeaf(tree, id);
  return { preset: "custom", tree: normalize(tree) };
}

/** The tree a reconciled layout draws. */
export function layoutTree(layout: PaneLayout): LayoutNode | null {
  return layout.preset === "custom" ? layout.tree : presetTree(layout.preset, layout.order);
}

/** The order a layout's panes read in (the main pane first for a preset). */
export function layoutOrder(layout: PaneLayout): string[] {
  return layout.preset === "custom" ? leaves(layout.tree) : [...layout.order];
}

/** Where the dragged pane lands in a tiled grid of n panes to sit in `corner`. */
export function cornerIndex(corner: Corner, n: number): number {
  const rows = tiledRows(n);
  if (rows.length === 0) return 0;
  const lastStart = n - rows[rows.length - 1]!;
  switch (corner) {
    case "top-left": return 0;
    case "top-right": return rows[0]! - 1;
    case "bottom-left": return lastStart;
    case "bottom-right": return n - 1;
  }
}

const SIDE_PRESET: Record<Edge, LayoutPreset> = {
  left: "main-vertical",
  right: "main-vertical-mirrored",
  top: "main-horizontal",
  bottom: "main-horizontal-mirrored",
};

/**
 * The layout after dropping `dragged` on `drop`, for the panes `ids`. A swap
 * keeps a preset (its order changes); an edge split makes the page custom; a
 * side or corner picks the matching preset with the dragged pane placed there.
 */
export function applyDrop(layout: PaneLayout | null, ids: readonly string[], dragged: string, drop: DropTarget): PaneLayout {
  const current = reconcile(layout, ids);
  if (!ids.includes(dragged)) return current;
  const order = layoutOrder(current);
  const rest = order.filter((id) => id !== dragged);
  switch (drop.kind) {
    case "stay": return current;
    case "swap": {
      if (drop.target === dragged || !ids.includes(drop.target)) return current;
      if (current.preset !== "custom") {
        return { preset: current.preset, order: order.map((id) => (id === dragged ? drop.target : id === drop.target ? dragged : id)) };
      }
      return { preset: "custom", tree: swapLeaves(current.tree, dragged, drop.target) };
    }
    case "split": {
      if (drop.target === dragged || !ids.includes(drop.target)) return current;
      const tree = layoutTree(current);
      const without = tree === null ? null : removeLeaf(tree, dragged);
      if (without === null) return current;
      return { preset: "custom", tree: splitBeside(without, drop.target, dragged, drop.edge) };
    }
    case "side": return { preset: SIDE_PRESET[drop.side], order: [dragged, ...rest] };
    case "corner": {
      const at = cornerIndex(drop.corner, ids.length);
      return { preset: "tiled", order: [...rest.slice(0, at), dragged, ...rest.slice(at)] };
    }
  }
}

/** Same arrangement: same preset and order, or the same tree. */
export function sameLayout(a: PaneLayout, b: PaneLayout): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The view's outer band, in pixels along each axis: a side zone is this deep;
 * a corner zone is CORNER_SCALE times it along both axes.
 */
export function sideBand(length: number): number {
  return Math.min(44, Math.max(20, length * 0.06));
}
export const CORNER_SCALE = 1.75;

/**
 * The drop zone under a point (pixels from the grid's top-left) while dragging
 * `dragged`, hit-tested against the committed layout (not the preview, so the
 * target cannot oscillate as panes slide). A pointer up to one band past the
 * grid's edge still means that side or corner (an overshoot); farther out is
 * "stay", so releasing there cancels the move. Null only for a degenerate grid.
 */
export function dropTarget(tree: LayoutNode | null, dragged: string, x: number, y: number, width: number, height: number): DropTarget | null {
  if (tree === null || width <= 0 || height <= 0) return null;
  const count = leaves(tree).length;
  const bx = sideBand(width);
  const by = sideBand(height);
  if (x < -bx || x > width + bx || y < -by || y > height + by) return { kind: "stay" };
  if (count > 1) {
    const cx = x < bx * CORNER_SCALE ? "left" : x > width - bx * CORNER_SCALE ? "right" : null;
    const cy = y < by * CORNER_SCALE ? "top" : y > height - by * CORNER_SCALE ? "bottom" : null;
    if (cx !== null && cy !== null) return { kind: "corner", corner: `${cy}-${cx}` as Corner };
    if (x < bx) return { kind: "side", side: "left" };
    if (x > width - bx) return { kind: "side", side: "right" };
    if (y < by) return { kind: "side", side: "top" };
    if (y > height - by) return { kind: "side", side: "bottom" };
  }
  for (const [id, r] of leafRects(tree)) {
    const left = r.x * width;
    const top = r.y * height;
    const w = r.w * width;
    const h = r.h * height;
    if (x < left || x > left + w || y < top || y > top + h) continue;
    if (id === dragged) return { kind: "stay" };
    const u = (x - left) / w;
    const v = (y - top) / h;
    const edges: [Edge, number][] = [["left", u], ["right", 1 - u], ["top", v], ["bottom", 1 - v]];
    const [edge, distance] = edges.reduce((best, next) => (next[1] < best[1] ? next : best));
    return distance < PANE_EDGE ? { kind: "split", target: id, edge } : { kind: "swap", target: id };
  }
  return null;
}

/** A short phrase for the drop the preview shows (the overlay's caption and the screen reader's). */
export function dropCaption(drop: DropTarget | null, titleOf: (id: string) => string): string {
  if (drop === null || drop.kind === "stay") return "Drop to keep this pane where it is";
  switch (drop.kind) {
    case "swap": return `Swap with ${titleOf(drop.target)}`;
    case "split": return `Split ${titleOf(drop.target)}: this pane takes its ${drop.edge} half`;
    case "side": return `${PRESET_LABELS[SIDE_PRESET[drop.side]]}: this pane is the main pane`;
    case "corner": return `Tiled grid, this pane in the ${drop.corner.replace("-", " ")} corner`;
  }
}

// Persistence: one map per window, page key to layout, most recent last. -----

/** The layout entries kept per window; the oldest arrangement is forgotten first. */
export const MAX_SAVED_LAYOUTS = 40;
const MAX_PANES = 64;
const MAX_DEPTH = 8;

const paneId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 4_096;

function parseNode(value: unknown, depth: number, seen: Set<string>): LayoutNode | null {
  if (typeof value !== "object" || value === null || depth > MAX_DEPTH) return null;
  const v = value as Record<string, unknown>;
  if ("leaf" in v) {
    if (!paneId(v["leaf"]) || seen.has(v["leaf"]) || seen.size >= MAX_PANES) return null;
    seen.add(v["leaf"]);
    return leaf(v["leaf"]);
  }
  const dir = v["dir"];
  const children = v["children"];
  const sizes = v["sizes"];
  if ((dir !== "row" && dir !== "col") || !Array.isArray(children) || !Array.isArray(sizes)) return null;
  if (children.length < 2 || children.length !== sizes.length) return null;
  if (!sizes.every((s) => typeof s === "number" && Number.isFinite(s) && s > 0)) return null;
  const parsed: LayoutNode[] = [];
  for (const child of children) {
    const node = parseNode(child, depth + 1, seen);
    if (node === null) return null;
    parsed.push(node);
  }
  return normalize({ dir, children: parsed, sizes: sizes as number[] });
}

/** One stored layout, or null when malformed. */
export function parseLayout(value: unknown): PaneLayout | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v["preset"] === "custom") {
    const tree = parseNode(v["tree"], 0, new Set());
    return tree === null ? null : { preset: "custom", tree };
  }
  if (!PRESETS.includes(v["preset"] as LayoutPreset)) return null;
  const order = v["order"];
  if (!Array.isArray(order) || order.length > MAX_PANES || !order.every(paneId) || new Set(order).size !== order.length) return null;
  return { preset: v["preset"] as LayoutPreset, order: [...order] };
}

/** Stored layouts per page key; anything malformed is dropped, the rest kept. */
export function parseLayouts(raw: string | null): Map<string, PaneLayout> {
  const out = new Map<string, PaneLayout>();
  if (raw === null || raw === "") return out;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return out;
    for (const entry of value.slice(-MAX_SAVED_LAYOUTS)) {
      if (!Array.isArray(entry) || entry.length !== 2 || !paneId(entry[0])) continue;
      const layout = parseLayout(entry[1]);
      if (layout !== null) out.set(entry[0], layout);
    }
  } catch {
    return new Map();
  }
  return out;
}

export function serializeLayouts(layouts: ReadonlyMap<string, PaneLayout>): string {
  return JSON.stringify([...layouts.entries()].slice(-MAX_SAVED_LAYOUTS));
}

export function layoutStorageKey(windowId: string): string {
  return `kairos.supervise.layout:${windowId}`;
}

/** The page a layout belongs to: the tasks level's page, or one task's page of agents. */
export function pageKey(taskId: string | null, page: number): string {
  return taskId === null ? `tasks:${page}` : `task:${taskId}:${page}`;
}

type Store = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem?(key: string): void };

/**
 * The window's saved arrangements, one per page. Writes happen on a drop or a
 * preset pick (user actions only), so each writes through at once.
 */
export class SuperviseLayouts {
  private layouts: Map<string, PaneLayout>;
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private readonly storage: Store | null;
  private readonly windowId: string;

  constructor(storage: Store | null, windowId: string) {
    this.storage = storage;
    this.windowId = windowId;
    let raw: string | null = null;
    try { raw = storage?.getItem(layoutStorageKey(windowId)) ?? null; } catch { raw = null; }
    this.layouts = parseLayouts(raw);
  }

  /** Bumps on every change, for useSyncExternalStore. */
  get current(): number { return this.version; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  get(key: string): PaneLayout | null {
    return this.layouts.get(key) ?? null;
  }

  set(key: string, layout: PaneLayout): void {
    const before = this.layouts.get(key);
    if (before !== undefined && sameLayout(before, layout)) return;
    this.layouts.delete(key);
    this.layouts.set(key, layout);
    while (this.layouts.size > MAX_SAVED_LAYOUTS) this.layouts.delete(this.layouts.keys().next().value as string);
    this.changed();
  }

  /** Forgets every arrangement (Reset layout). */
  clear(): void {
    if (this.layouts.size === 0) return;
    this.layouts = new Map();
    this.changed();
  }

  private changed(): void {
    this.version += 1;
    try { this.storage?.setItem(layoutStorageKey(this.windowId), serializeLayouts(this.layouts)); } catch { /* storage full or blocked: the layout still applies this session */ }
    for (const listener of this.listeners) listener();
  }
}
