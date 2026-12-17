// KAI-130: the dependency tree's layout, a layered (Sugiyama-style) drawing of
// the task graph. Pure: no React, no DOM, so node tests cover it directly.
//
// Edges run prerequisite → dependent, so work reads in the flow direction
// (left to right, or top to bottom). The steps, each chosen so the picture is
// compact and reads naturally:
//   1. Clean the graph: drop self-loops, duplicates, and edges to unknown
//      tasks; reverse a cycle's back edge (the process refuses cycles, so this
//      is defensive); hide edges a longer path already implies (transitive
//      reduction: KAI-057 waits on 11 tasks, most of them through each other).
//   2. Split into connected chains. A task with no edges joins the grid of
//      unlinked tasks at the end instead of stretching a layer.
//   3. Layers: longest path from the sources, then each task moves to the
//      layer that shortens its edges (a prerequisite with one dependent sits
//      right before it, not at the far left with a long edge across). With
//      `maxAcross`, a layer too wide for it wraps into several (KAI-238).
//   4. Long edges get one waypoint per layer they cross, so they route
//      between tasks instead of through them.
//   5. Order inside a layer: depth-first start, then barycenter sweeps down
//      and up with adjacent transposition, keeping the order with the fewest
//      crossings.
//   6. Positions across the flow: each task moves toward the mean of its
//      neighbours while keeping its order and a minimum gap (weighted
//      isotonic regression, pool-adjacent-violators), alternating directions,
//      so chains run straight and a parent centres on its children.
//   7. Chains are shelf-packed side by side up to the target width, largest
//      first; unlinked tasks fill rows below a label.

export type Orientation = "lr" | "tb";
export type Point = { x: number; y: number };
export type GraphEdge = { from: string; to: string };

export type TreeLayoutOptions = {
  orientation: Orientation;
  nodeWidth: number;
  nodeHeight: number;
  /** Space between layers, along the flow; edges curve inside it. */
  layerGap: number;
  /** Space between two tasks of one layer. */
  nodeGap: number;
  /** Space a long edge's waypoint keeps from its neighbours in a layer. */
  waypointGap: number;
  /** Space between packed chains, and before the unlinked tasks. */
  componentGap: number;
  /** Chains wrap onto a new shelf, and unlinked tasks onto a new row, past this width. */
  targetWidth: number;
  /** Widest a chain may run across the flow before its layers wrap; Infinity never wraps. A chain that cannot fit takes its narrowest form. */
  maxAcross: number;
  /** Height kept for the unlinked tasks' label. */
  isolatedHeader: number;
};

export const TREE_LAYOUT_DEFAULTS: TreeLayoutOptions = {
  orientation: "lr",
  nodeWidth: 208,
  nodeHeight: 48,
  layerGap: 64,
  nodeGap: 12,
  waypointGap: 6,
  componentGap: 40,
  targetWidth: 1200,
  maxAcross: Infinity,
  isolatedHeader: 30,
};

export type LaidNode = { id: string; x: number; y: number; width: number; height: number; layer: number; component: number; isolated: boolean };
export type LaidEdge = { from: string; to: string; points: Point[]; path: string };
export type TreeLayout = {
  nodes: LaidNode[];
  edges: LaidEdge[];
  /** Edges hidden because a longer path implies them (prerequisite → dependent). */
  implied: GraphEdge[];
  /** Where the unlinked tasks' label goes; null when every task has an edge. */
  isolatedLabel: Point | null;
  width: number;
  height: number;
  /** Edge crossings left after ordering, summed over the chains. */
  crossings: number;
};

// ----------------------------------------------------------------------- graph cleanup

/** Keeps edges between known, distinct nodes, once each. */
export function cleanEdges(ids: readonly string[], edges: readonly GraphEdge[]): GraphEdge[] {
  const known = new Set(ids);
  const seen = new Set<string>();
  const out: GraphEdge[] = [];
  for (const e of edges) {
    if (e.from === e.to || !known.has(e.from) || !known.has(e.to)) continue;
    const key = `${e.from}\u0000${e.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ from: e.from, to: e.to });
  }
  return out;
}

/** Reverses each back edge of a depth-first walk in node order, which leaves a DAG. */
export function breakCycles(ids: readonly string[], edges: readonly GraphEdge[]): GraphEdge[] {
  const succ = new Map<string, number[]>(ids.map((id) => [id, []]));
  edges.forEach((e, i) => succ.get(e.from)!.push(i));
  const state = new Map<string, 1 | 2>();
  const reversed = new Set<number>();
  const visit = (start: string) => {
    // Iterative depth-first walk; a frame is a node and the next edge to try.
    const stack: { id: string; next: number }[] = [{ id: start, next: 0 }];
    state.set(start, 1);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const out = succ.get(frame.id)!;
      if (frame.next >= out.length) { state.set(frame.id, 2); stack.pop(); continue; }
      const index = out[frame.next++]!;
      const to = edges[index]!.to;
      const s = state.get(to);
      if (s === 1) reversed.add(index);
      else if (s === undefined) { state.set(to, 1); stack.push({ id: to, next: 0 }); }
    }
  };
  for (const id of ids) if (!state.has(id)) visit(id);
  if (reversed.size === 0) return edges.slice();
  return cleanEdges(ids, edges.map((e, i) => (reversed.has(i) ? { from: e.to, to: e.from } : e)));
}

/** A topological order of a DAG; ties keep the node order. */
export function topologicalOrder(ids: readonly string[], edges: readonly GraphEdge[]): string[] {
  const rank = new Map(ids.map((id, i) => [id, i]));
  const indegree = new Map(ids.map((id) => [id, 0]));
  const succ = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of edges) { indegree.set(e.to, indegree.get(e.to)! + 1); succ.get(e.from)!.push(e.to); }
  const ready = ids.filter((id) => indegree.get(id) === 0);
  const out: string[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => rank.get(a)! - rank.get(b)!);
    const id = ready.shift()!;
    out.push(id);
    for (const to of succ.get(id)!) {
      const left = indegree.get(to)! - 1;
      indegree.set(to, left);
      if (left === 0) ready.push(to);
    }
  }
  return out;
}

/**
 * Splits a DAG's edges into the ones to draw and the ones a longer path implies
 * (u → w is implied when u → v → … → w exists for another successor v).
 */
export function transitiveReduction(ids: readonly string[], edges: readonly GraphEdge[]): { kept: GraphEdge[]; implied: GraphEdge[] } {
  const order = topologicalOrder(ids, edges);
  const succ = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of edges) succ.get(e.from)!.push(e.to);
  // Descendants of each node, built from the sinks back.
  const below = new Map<string, Set<string>>();
  for (const id of [...order].reverse()) {
    const set = new Set<string>();
    for (const to of succ.get(id)!) { set.add(to); for (const d of below.get(to)!) set.add(d); }
    below.set(id, set);
  }
  const kept: GraphEdge[] = [];
  const implied: GraphEdge[] = [];
  for (const e of edges) {
    const viaOther = succ.get(e.from)!.some((other) => other !== e.to && below.get(other)!.has(e.to));
    (viaOther ? implied : kept).push(e);
  }
  return { kept, implied };
}

/** Weakly connected groups of nodes with at least one edge, each in node order; the rest are isolated. */
export function components(ids: readonly string[], edges: readonly GraphEdge[]): { groups: string[][]; isolated: string[] } {
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let cur = id;
    while (parent.get(cur) !== root) { const next = parent.get(cur)!; parent.set(cur, root); cur = next; }
    return root;
  };
  const linked = new Set<string>();
  for (const e of edges) {
    linked.add(e.from); linked.add(e.to);
    const a = find(e.from), b = find(e.to);
    if (a !== b) parent.set(b, a);
  }
  const byRoot = new Map<string, string[]>();
  const isolated: string[] = [];
  for (const id of ids) {
    if (!linked.has(id)) { isolated.push(id); continue; }
    const root = find(id);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root)!.push(id);
  }
  return { groups: [...byRoot.values()], isolated };
}

// ----------------------------------------------------------------------- layering

/**
 * Layers for a connected DAG with the least total edge length (network
 * simplex, Gansner et al. 1993, as Graphviz dot and dagre do it). A whole
 * group moves together: a prerequisite chain whose only dependent sits deep
 * in the graph slides right up to it instead of hanging at the far left with
 * long edges across. Starts from longest-path layers; the result is
 * normalized so the first layer is 0.
 */
export function assignLayers(ids: readonly string[], edges: readonly GraphEdge[]): Map<string, number> {
  const n = ids.length;
  const index = new Map(ids.map((id, i) => [id, i]));
  const tail = edges.map((e) => index.get(e.from)!);
  const head = edges.map((e) => index.get(e.to)!);
  const incident: number[][] = Array.from({ length: n }, () => []);
  edges.forEach((_, k) => { incident[tail[k]!]!.push(k); incident[head[k]!]!.push(k); });
  // Longest path: every node as early as its prerequisites allow.
  const rank = new Array<number>(n).fill(0);
  for (const id of topologicalOrder(ids, edges)) {
    const v = index.get(id)!;
    for (const k of incident[v]!) if (head[k] === v) rank[v] = Math.max(rank[v]!, rank[tail[k]!]! + 1);
  }
  const slack = (k: number) => rank[head[k]!]! - rank[tail[k]!]! - 1;
  if (n > 1 && edges.length > 0) {
    // A spanning tree of tight edges: grow it from node 0, shifting the tree to tighten the nearest edge.
    const inTree = new Array<boolean>(n).fill(false);
    const tree = new Set<number>();
    inTree[0] = true;
    let size = 1;
    const grow = () => {
      const stack = ids.map((_, i) => i).filter((i) => inTree[i]);
      while (stack.length > 0) {
        const v = stack.pop()!;
        for (const k of incident[v]!) {
          const w = tail[k] === v ? head[k]! : tail[k]!;
          if (inTree[w] || slack(k) !== 0) continue;
          inTree[w] = true; tree.add(k); size += 1; stack.push(w);
        }
      }
    };
    grow();
    while (size < n) {
      let best = -1;
      edges.forEach((_, k) => {
        if (inTree[tail[k]!] === inTree[head[k]!]) return;
        if (best < 0 || slack(k) < slack(best)) best = k;
      });
      const delta = inTree[tail[best]!] ? slack(best) : -slack(best);
      for (let v = 0; v < n; v += 1) if (inTree[v]) rank[v]! += delta;
      grow();
    }
    // The side of the tree that holds `start` once tree edge `cut` is removed.
    const sideOf = (cut: number, start: number): boolean[] => {
      const side = new Array<boolean>(n).fill(false);
      side[start] = true;
      const stack = [start];
      while (stack.length > 0) {
        const v = stack.pop()!;
        for (const k of incident[v]!) {
          if (k === cut || !tree.has(k)) continue;
          const w = tail[k] === v ? head[k]! : tail[k]!;
          if (!side[w]) { side[w] = true; stack.push(w); }
        }
      }
      return side;
    };
    // Cut value: edges from the tail side to the head side, minus edges back.
    const cutValue = (t: number): { value: number; tailSide: boolean[] } => {
      const tailSide = sideOf(t, tail[t]!);
      let value = 0;
      edges.forEach((_, k) => {
        const from = tailSide[tail[k]!], to = tailSide[head[k]!];
        if (from && !to) value += 1;
        else if (!from && to) value -= 1;
      });
      return { value, tailSide };
    };
    const reRank = () => {
      const seen = new Array<boolean>(n).fill(false);
      seen[0] = true;
      const stack = [0];
      while (stack.length > 0) {
        const v = stack.pop()!;
        for (const k of incident[v]!) {
          if (!tree.has(k)) continue;
          const w = tail[k] === v ? head[k]! : tail[k]!;
          if (seen[w]) continue;
          seen[w] = true;
          rank[w] = tail[k] === v ? rank[v]! + 1 : rank[v]! - 1;
          stack.push(w);
        }
      }
    };
    // Pivot while a tree edge has a negative cut value; the cap only guards against degenerate cycling.
    for (let iter = 0; iter < 20 * n; iter += 1) {
      let leave = -1, tailSide: boolean[] = [];
      for (const t of [...tree].sort((x, y) => x - y)) {
        const cut = cutValue(t);
        if (cut.value < 0) { leave = t; tailSide = cut.tailSide; break; }
      }
      if (leave < 0) break;
      // Entering edge: from the head side back to the tail side, least slack.
      let enter = -1;
      edges.forEach((_, k) => {
        if (tree.has(k) || tailSide[tail[k]!] || !tailSide[head[k]!]) return;
        if (enter < 0 || slack(k) < slack(enter)) enter = k;
      });
      if (enter < 0) break;
      tree.delete(leave);
      tree.add(enter);
      reRank();
    }
  }
  const min = Math.min(...rank);
  return new Map(ids.map((id, i) => [id, rank[i]! - min]));
}

// ----------------------------------------------------------------------- ordering

type Item = {
  /** The task, or null for a long edge's waypoint. */
  id: string | null;
  layer: number;
  /** Tie-break: the node order of the task (or of the edge's source for a waypoint). */
  rank: number;
  preds: number[];
  succs: number[];
};

/** Crossings between two adjacent layers' segments: inversions of the lower ends, sorted by upper end. */
function crossingsBetween(items: readonly Item[], upper: readonly number[], posLower: ReadonlyMap<number, number>, posUpper: ReadonlyMap<number, number>): number {
  const pairs: [number, number][] = [];
  for (const u of upper) for (const s of items[u]!.succs) pairs.push([posUpper.get(u)!, posLower.get(s)!]);
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  // Fenwick tree over lower positions: count earlier segments that end further right.
  const size = posLower.size + 1;
  const tree = new Array<number>(size + 1).fill(0);
  let crossings = 0, seen = 0;
  for (const [, low] of pairs) {
    let atOrBelow = 0;
    for (let i = low + 1; i > 0; i -= i & -i) atOrBelow += tree[i]!;
    crossings += seen - atOrBelow;
    for (let i = low + 1; i <= size; i += i & -i) tree[i]! += 1;
    seen += 1;
  }
  return crossings;
}

function positions(layer: readonly number[]): Map<number, number> {
  return new Map(layer.map((item, i) => [item, i]));
}

export function totalCrossings(items: readonly Item[], layers: readonly number[][]): number {
  let total = 0;
  for (let i = 0; i + 1 < layers.length; i += 1) total += crossingsBetween(items, layers[i]!, positions(layers[i + 1]!), positions(layers[i]!));
  return total;
}

/** Crossings among the segments of v and w (v left of w) toward one neighbour layer. */
function pairCrossings(nv: readonly number[], nw: readonly number[], pos: ReadonlyMap<number, number>): number {
  let c = 0;
  for (const a of nv) for (const b of nw) if (pos.get(a)! > pos.get(b)!) c += 1;
  return c;
}

type Measure = "barycenter" | "median";

/** Where a node wants to sit: the mean, or the median, of its neighbours' positions; null with no neighbours. */
function centre(positions: number[], measure: Measure): number | null {
  if (positions.length === 0) return null;
  if (measure === "barycenter") return positions.reduce((s, p) => s + p, 0) / positions.length;
  const sorted = positions.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Reorders one layer by its neighbours' positions in the reference layer; nodes without neighbours keep their slots. */
function sortLayer(items: readonly Item[], layer: number[], ref: ReadonlyMap<number, number>, down: boolean, measure: Measure): number[] {
  const keyed = layer.map((item, slot) => {
    const ns = down ? items[item]!.preds : items[item]!.succs;
    const value = centre(ns.map((n) => ref.get(n)!), measure);
    return { item, slot, value };
  });
  const movable = keyed.filter((k) => k.value !== null).sort((a, b) => a.value! - b.value! || a.slot - b.slot);
  const out = new Array<number>(layer.length);
  for (const k of keyed) if (k.value === null) out[k.slot] = k.item;
  let next = 0;
  for (let slot = 0; slot < out.length; slot += 1) if (out[slot] === undefined) out[slot] = movable[next++]!.item;
  return out;
}

/** Swaps adjacent items while that removes crossings with the layers above and below. */
function transpose(items: readonly Item[], layers: number[][]): void {
  for (let pass = 0; pass < 8; pass += 1) {
    let improved = false;
    for (let l = 0; l < layers.length; l += 1) {
      const layer = layers[l]!;
      const above = l > 0 ? positions(layers[l - 1]!) : null;
      const below = l + 1 < layers.length ? positions(layers[l + 1]!) : null;
      for (let j = 0; j + 1 < layer.length; j += 1) {
        const v = items[layer[j]!]!, w = items[layer[j + 1]!]!;
        let keep = 0, swap = 0;
        if (above !== null) { keep += pairCrossings(v.preds, w.preds, above); swap += pairCrossings(w.preds, v.preds, above); }
        if (below !== null) { keep += pairCrossings(v.succs, w.succs, below); swap += pairCrossings(w.succs, v.succs, below); }
        if (swap < keep) { [layer[j], layer[j + 1]] = [layer[j + 1]!, layer[j]!]; improved = true; }
      }
    }
    if (!improved) return;
  }
}

/** A small deterministic generator (LCG) for the restarts' shuffled starts. */
function generator(seed: number): () => number {
  let state = (seed * 2654435761) % 2147483648;
  return () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
}

/**
 * Depth-first from the sources: related tasks start next to each other.
 * Seed 0 visits in rank (task) order; another seed visits in a shuffled,
 * reproducible order, for a restart.
 */
function initialOrder(items: readonly Item[], layerCount: number, seed = 0): number[][] {
  const layers: number[][] = Array.from({ length: layerCount }, () => []);
  const seen = new Set<number>();
  const next = generator(seed);
  const key = seed === 0 ? items.map((it) => it.rank) : items.map(() => next());
  const byRank = (a: number, b: number) => key[a]! - key[b]! || a - b;
  const visit = (start: number) => {
    const stack = [start];
    while (stack.length > 0) {
      const i = stack.pop()!;
      if (seen.has(i)) continue;
      seen.add(i);
      layers[items[i]!.layer]!.push(i);
      // Push in reverse so the lowest-ranked successor is visited first.
      for (const s of [...items[i]!.succs].sort(byRank).reverse()) if (!seen.has(s)) stack.push(s);
    }
  };
  const sources = items.map((_, i) => i).filter((i) => items[i]!.preds.length === 0).sort(byRank);
  for (const s of sources) visit(s);
  for (let i = 0; i < items.length; i += 1) if (!seen.has(i)) visit(i);
  return layers;
}

/** Restarts for a graph of this many items and segments: more for small graphs, where they are cheap. */
export function restartsFor(items: number, segments: number): number {
  return Math.max(1, Math.min(12, Math.floor(2400 / Math.max(1, items + segments))));
}

/**
 * Layer orders with few crossings. From the depth-first start in task order,
 * and from a few reproducible shuffled starts, four runs each (mean or median
 * of neighbours, first sweep down or up) sweep until they stop improving; the
 * order with the fewest crossings wins. Ties keep the earlier run, so the
 * result is deterministic and the task-order start wins when nothing beats it.
 */
export function orderLayers(items: readonly Item[], layerCount: number): { layers: number[][]; crossings: number } {
  let best: number[][] = [];
  let bestCrossings = Number.POSITIVE_INFINITY;
  const restarts = restartsFor(items.length, items.reduce((n, it) => n + it.succs.length, 0));
  for (let seed = 0; seed < restarts && bestCrossings > 0; seed += 1) {
    const start = initialOrder(items, layerCount, seed);
    transpose(items, start);
    const startCrossings = totalCrossings(items, start);
    if (startCrossings < bestCrossings) { best = start.map((l) => l.slice()); bestCrossings = startCrossings; }
    for (const measure of ["barycenter", "median"] as const) {
      for (const firstDown of [true, false]) {
        orderRun(items, start, measure, firstDown, (layers, crossings) => {
          if (crossings < bestCrossings) { best = layers.map((l) => l.slice()); bestCrossings = crossings; }
        });
      }
    }
  }
  return { layers: best, crossings: bestCrossings };
}

/** One run of alternating sweeps from a start order, reporting each result. */
function orderRun(items: readonly Item[], start: readonly number[][], measure: Measure, firstDown: boolean, report: (layers: number[][], crossings: number) => void): void {
  let layers = start.map((l) => l.slice());
  let runBest = totalCrossings(items, layers), stale = 0;
  for (let iter = 0; iter < 32 && runBest > 0 && stale < 6; iter += 1) {
    const down = (iter % 2 === 0) === firstDown;
    layers = layers.map((l) => l.slice());
    if (down) for (let l = 1; l < layers.length; l += 1) layers[l] = sortLayer(items, layers[l]!, positions(layers[l - 1]!), true, measure);
    else for (let l = layers.length - 2; l >= 0; l -= 1) layers[l] = sortLayer(items, layers[l]!, positions(layers[l + 1]!), false, measure);
    transpose(items, layers);
    const crossings = totalCrossings(items, layers);
    if (crossings < runBest) { runBest = crossings; stale = 0; } else stale += 1;
    report(layers, crossings);
  }
}

// ----------------------------------------------------------------------- placement across the flow

/**
 * Weighted isotonic regression (pool adjacent violators): the nondecreasing
 * sequence closest to `targets` in weighted squared distance.
 */
export function isotonic(targets: readonly number[], weights: readonly number[]): number[] {
  const blocks: { sum: number; weight: number; count: number }[] = [];
  targets.forEach((t, i) => {
    blocks.push({ sum: t * weights[i]!, weight: weights[i]!, count: 1 });
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1]!, a = blocks[blocks.length - 2]!;
      if (a.sum / a.weight <= b.sum / b.weight) break;
      blocks.pop();
      a.sum += b.sum; a.weight += b.weight; a.count += b.count;
    }
  });
  const out: number[] = [];
  for (const b of blocks) for (let k = 0; k < b.count; k += 1) out.push(b.sum / b.weight);
  return out;
}

/**
 * Centres across the flow, per item. Each layer is placed as close as its
 * order and gaps allow to its neighbours' centres: down, up, down, …, and a
 * last pass toward both sides. With a finite `within`, every layer stays inside
 * 0..within (or the widest layer's own span, if that is more): clipping an
 * isotonic fit to a range is the best fit in that range.
 */
function placeAcross(items: readonly Item[], layers: readonly number[][], size: (i: number) => number, gap: (a: number, b: number) => number, within: number): number[] {
  const center = new Array<number>(items.length).fill(0);
  const offsets = layers.map((layer) => {
    const off = [0];
    for (let j = 1; j < layer.length; j += 1) off.push(off[j - 1]! + (size(layer[j - 1]!) + size(layer[j]!)) / 2 + gap(layer[j - 1]!, layer[j]!));
    return off;
  });
  layers.forEach((layer, l) => layer.forEach((item, j) => { center[item] = offsets[l]![j]!; }));
  const ends = layers.map((layer, l) => ({ lead: size(layer[0]!) / 2, rest: offsets[l]![layer.length - 1]! + size(layer[layer.length - 1]!) / 2 }));
  const bound = Math.max(within, ...ends.map((e) => e.lead + e.rest));
  const clip = (z: number, l: number) => (Number.isFinite(within) ? Math.min(bound - ends[l]!.rest, Math.max(ends[l]!.lead, z)) : z);
  const weight = (i: number) => (items[i]!.id === null ? 2 : 1);
  const placeLayer = (l: number, side: "up" | "down" | "both") => {
    const layer = layers[l]!, off = offsets[l]!;
    const targets = layer.map((item, j) => {
      const it = items[item]!;
      const ns = side === "down" ? it.preds : side === "up" ? it.succs : [...it.preds, ...it.succs];
      const want = ns.length === 0 ? center[item]! : ns.reduce((s, n) => s + center[n]!, 0) / ns.length;
      return want - off[j]!;
    });
    const z = isotonic(targets, layer.map(weight));
    layer.forEach((item, j) => { center[item] = clip(z[j]!, l) + off[j]!; });
  };
  const passes = 8;
  for (let p = 0; p < passes; p += 1) {
    if (p % 2 === 0) for (let l = 1; l < layers.length; l += 1) placeLayer(l, "down");
    else for (let l = layers.length - 2; l >= 0; l -= 1) placeLayer(l, "up");
  }
  for (let l = 0; l < layers.length; l += 1) placeLayer(l, "both");
  return center;
}

// ----------------------------------------------------------------------- one chain

/**
 * Splits every layer of more than `cap` tasks into consecutive layers of at
 * most `cap` (KAI-238). Tasks of one layer never depend on each other, so any
 * split keeps edges flowing forward. Tasks that mostly end edges go first and
 * tasks that mostly start them last, which keeps the edges short.
 */
export function wrapLayers(ids: readonly string[], edges: readonly GraphEdge[], layerOf: ReadonlyMap<string, number>, cap: number): Map<string, number> {
  const score = new Map(ids.map((id) => [id, 0]));
  for (const e of edges) { score.set(e.from, score.get(e.from)! + 1); score.set(e.to, score.get(e.to)! - 1); }
  const layers: string[][] = [];
  for (const id of ids) (layers[layerOf.get(id)!] ??= []).push(id);
  const out = new Map<string, number>();
  let next = 0;
  for (const layer of layers) {
    const rows = Math.ceil(layer.length / cap), perRow = Math.ceil(layer.length / rows);
    // sort is stable, so equal scores keep the given (key) order.
    [...layer].sort((a, b) => score.get(a)! - score.get(b)!).forEach((id, i) => out.set(id, next + Math.floor(i / perRow)));
    next += Math.ceil(layer.length / perRow);
  }
  return out;
}

/** One chain, its layers wrapped until it fits `maxAcross` (or as narrow as it gets). */
function layoutChain(ids: readonly string[], edges: readonly GraphEdge[], rankOf: ReadonlyMap<string, number>, component: number, opts: TreeLayoutOptions): ChainLayout {
  const layerOf = assignLayers(ids, edges);
  let best = layoutLayers(ids, edges, layerOf, rankOf, component, opts);
  const across = (c: ChainLayout) => (opts.orientation === "lr" ? c.height : c.width);
  if (across(best) <= opts.maxAcross) return best;
  const counts = new Map<number, number>();
  for (const l of layerOf.values()) counts.set(l, (counts.get(l) ?? 0) + 1);
  const size = opts.orientation === "lr" ? opts.nodeHeight : opts.nodeWidth;
  const fits = Math.floor((opts.maxAcross + opts.nodeGap) / (size + opts.nodeGap));
  // A layer also holds the long edges passing it, so the first cap that fits may be below what the tasks alone allow.
  for (let cap = Math.max(1, Math.min(fits, Math.max(...counts.values()))); cap >= 1; cap -= 1) {
    const next = layoutLayers(ids, edges, wrapLayers(ids, edges, layerOf, cap), rankOf, component, opts);
    if (across(next) < across(best)) best = next;
    if (across(best) <= opts.maxAcross) break;
  }
  return best;
}

type ChainLayout = { width: number; height: number; size: number; crossings: number; build: (dx: number, dy: number) => { nodes: LaidNode[]; edges: LaidEdge[] } };

function layoutLayers(ids: readonly string[], edges: readonly GraphEdge[], layerOf: ReadonlyMap<string, number>, rankOf: ReadonlyMap<string, number>, component: number, opts: TreeLayoutOptions): ChainLayout {
  const lr = opts.orientation === "lr";
  const flowSize = lr ? opts.nodeWidth : opts.nodeHeight;
  const acrossSize = lr ? opts.nodeHeight : opts.nodeWidth;
  const items: Item[] = [];
  const index = new Map<string, number>();
  for (const id of ids) { index.set(id, items.length); items.push({ id, layer: layerOf.get(id)!, rank: rankOf.get(id)!, preds: [], succs: [] }); }
  // Each edge becomes a chain of items, one waypoint per layer it crosses.
  const chains = edges.map((e) => {
    const from = index.get(e.from)!, to = index.get(e.to)!;
    const chain = [from];
    for (let l = items[from]!.layer + 1; l < items[to]!.layer; l += 1) { chain.push(items.length); items.push({ id: null, layer: l, rank: items[from]!.rank, preds: [], succs: [] }); }
    chain.push(to);
    for (let k = 0; k + 1 < chain.length; k += 1) { items[chain[k]!]!.succs.push(chain[k + 1]!); items[chain[k + 1]!]!.preds.push(chain[k]!); }
    return { edge: e, chain };
  });
  const layerCount = Math.max(...items.map((i) => i.layer)) + 1;
  const { layers, crossings } = orderLayers(items, layerCount);
  const size = (i: number) => (items[i]!.id === null ? 0 : acrossSize);
  const gap = (a: number, b: number) => (items[a]!.id !== null && items[b]!.id !== null ? opts.nodeGap : opts.waypointGap + (items[a]!.id !== null || items[b]!.id !== null ? opts.nodeGap / 2 : 0));
  const center = placeAcross(items, layers, size, gap, opts.maxAcross);
  const min = Math.min(...items.map((_, i) => center[i]! - size(i) / 2));
  const max = Math.max(...items.map((_, i) => center[i]! + size(i) / 2));
  const across = (i: number) => center[i]! - min;
  const flowAt = (layer: number) => layer * (flowSize + opts.layerGap);

  // Ports: a task's edges leave (and arrive) spread a little along its side, in the order of where they go.
  const portOffset = new Map<string, number>();
  const spread = (list: { key: string; toward: number }[]) => {
    list.sort((a, b) => a.toward - b.toward);
    const step = list.length < 2 ? 0 : Math.min(10, (acrossSize * 0.6) / (list.length - 1));
    list.forEach((p, k) => portOffset.set(p.key, (k - (list.length - 1) / 2) * step));
  };
  const outgoing = new Map<number, { key: string; toward: number }[]>();
  const incoming = new Map<number, { key: string; toward: number }[]>();
  chains.forEach(({ chain }, n) => {
    const first = chain[0]!, last = chain[chain.length - 1]!;
    if (!outgoing.has(first)) outgoing.set(first, []);
    if (!incoming.has(last)) incoming.set(last, []);
    outgoing.get(first)!.push({ key: `o${n}`, toward: across(chain[1]!) });
    incoming.get(last)!.push({ key: `i${n}`, toward: across(chain[chain.length - 2]!) });
  });
  for (const list of outgoing.values()) spread(list);
  for (const list of incoming.values()) spread(list);

  const build = (dx: number, dy: number) => {
    const xy = (flow: number, acr: number): Point => (lr ? { x: flow + dx, y: acr + dy } : { x: acr + dx, y: flow + dy });
    const nodes: LaidNode[] = ids.map((id) => {
      const i = index.get(id)!;
      const p = xy(flowAt(items[i]!.layer), across(i) - acrossSize / 2);
      return { id, x: p.x, y: p.y, width: opts.nodeWidth, height: opts.nodeHeight, layer: items[i]!.layer, component, isolated: false };
    });
    const laid: LaidEdge[] = chains.map(({ edge, chain }, n) => {
      const first = chain[0]!, last = chain[chain.length - 1]!;
      // Along the flow: leave the source's far side, run straight through each waypoint's layer, enter the target's near side.
      const pts: { flow: number; across: number; straight: boolean }[] = [];
      pts.push({ flow: flowAt(items[first]!.layer) + flowSize, across: across(first) + portOffset.get(`o${n}`)!, straight: false });
      for (const w of chain.slice(1, -1)) {
        pts.push({ flow: flowAt(items[w]!.layer), across: across(w), straight: false });
        pts.push({ flow: flowAt(items[w]!.layer) + flowSize, across: across(w), straight: true });
      }
      pts.push({ flow: flowAt(items[last]!.layer), across: across(last) + portOffset.get(`i${n}`)!, straight: false });
      const points = pts.map((p) => xy(p.flow, p.across));
      let d = `M${fmt(points[0]!.x)} ${fmt(points[0]!.y)}`;
      for (let k = 1; k < pts.length; k += 1) {
        const a = pts[k - 1]!, b = pts[k]!, q = points[k]!;
        if (b.straight) { d += ` L${fmt(q.x)} ${fmt(q.y)}`; continue; }
        const bend = (b.flow - a.flow) / 2;
        const c1 = xy(a.flow + bend, a.across), c2 = xy(b.flow - bend, b.across);
        d += ` C${fmt(c1.x)} ${fmt(c1.y)}, ${fmt(c2.x)} ${fmt(c2.y)}, ${fmt(q.x)} ${fmt(q.y)}`;
      }
      return { from: edge.from, to: edge.to, points, path: d };
    });
    return { nodes, edges: laid };
  };

  const flowExtent = flowAt(layerCount - 1) + flowSize;
  const acrossExtent = max - min;
  return { width: lr ? flowExtent : acrossExtent, height: lr ? acrossExtent : flowExtent, size: ids.length, crossings, build };
}

const fmt = (n: number): string => (Math.round(n * 10) / 10).toString();

// ----------------------------------------------------------------------- the whole graph

/**
 * Lays out the graph. `ids` is the node order every tie-break follows (the
 * caller passes tasks by key). Edges run prerequisite → dependent.
 */
export function layoutTree(ids: readonly string[], rawEdges: readonly GraphEdge[], options: Partial<TreeLayoutOptions> = {}): TreeLayout {
  const opts: TreeLayoutOptions = { ...TREE_LAYOUT_DEFAULTS, ...options };
  const unique = [...new Set(ids)];
  const rankOf = new Map(unique.map((id, i) => [id, i]));
  const dag = breakCycles(unique, cleanEdges(unique, rawEdges));
  const { kept, implied } = transitiveReduction(unique, dag);
  const { groups, isolated } = components(unique, kept);
  const chains = groups.map((group, c) => {
    const inGroup = new Set(group);
    return layoutChain(group, kept.filter((e) => inGroup.has(e.from)), rankOf, c, opts);
  });
  // Largest chains first; equal sizes keep their first task's order.
  const packOrder = chains.map((_, i) => i).sort((a, b) => chains[b]!.size - chains[a]!.size || a - b);
  const target = Math.max(opts.targetWidth, ...chains.map((c) => c.width));
  const nodes: LaidNode[] = [];
  const edges: LaidEdge[] = [];
  let x = 0, y = 0, shelf = 0, width = 0;
  for (const i of packOrder) {
    const chain = chains[i]!;
    if (x > 0 && x + chain.width > target) { y += shelf + opts.componentGap; x = 0; shelf = 0; }
    const placed = chain.build(x, y);
    nodes.push(...placed.nodes); edges.push(...placed.edges);
    width = Math.max(width, x + chain.width);
    shelf = Math.max(shelf, chain.height);
    x += chain.width + opts.componentGap;
  }
  let height = chains.length > 0 ? y + shelf : 0;
  let isolatedLabel: Point | null = null;
  if (isolated.length > 0) {
    const top = chains.length > 0 ? height + opts.componentGap : 0;
    isolatedLabel = { x: 0, y: top };
    const gapX = opts.nodeGap, gapY = opts.nodeGap;
    const columns = Math.max(1, Math.floor((target + gapX) / (opts.nodeWidth + gapX)));
    isolated.forEach((id, k) => {
      const col = k % columns, row = Math.floor(k / columns);
      nodes.push({ id, x: col * (opts.nodeWidth + gapX), y: top + opts.isolatedHeader + row * (opts.nodeHeight + gapY), width: opts.nodeWidth, height: opts.nodeHeight, layer: 0, component: -1, isolated: true });
    });
    const rows = Math.ceil(isolated.length / columns);
    width = Math.max(width, Math.min(isolated.length, columns) * (opts.nodeWidth + gapX) - gapX);
    height = top + opts.isolatedHeader + rows * (opts.nodeHeight + gapY) - gapY;
  }
  return { nodes, edges, implied, isolatedLabel, width, height, crossings: chains.reduce((s, c) => s + c.crossings, 0) };
}
