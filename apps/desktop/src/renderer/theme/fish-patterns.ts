// KAI-352: the pixel fish of Dark Water, and the ones a person paints. A pattern is a small grid of
// colors with a name; each saved pattern is one fish in the water. Names are labels and nothing else.
import { browserStorage, isHex, type Storage } from "./background-theme.js";

export const FISH_W = 18;
export const FISH_H = 11;
/** The columns that wag: the tail is on the left, the fish faces right. */
export const FISH_TAIL = 4;
export const MAX_PATTERNS = 12;
export const NAME_MAX = 24;
export const PATTERNS_KEY = "kairos.appearance.fish";
export type Cells = readonly (string | null)[];
export type FishPattern = { id: string; name: string; cells: Cells };

/* b body, s stripe, f fin, l belly, w eye white, e pupil. */
const TEMPLATE = [
  "........ff........",
  ".......ffff.......",
  "f.....bbsbbb......",
  "ff..bbbbsbbbsb....",
  "fff.bbbbsbbbswb...",
  ".ffbbbbbsbbbsebb..",
  "fff.bbbbsbbbsbbb..",
  "ff..llllslllsb....",
  "f.....llslll......",
  ".......ff.f.......",
  "........f.........",
];

const shade = (hex: string, to: number, by: number) =>
  `#${[1, 3, 5].map((i) => { const v = parseInt(hex.slice(i, i + 2), 16); return Math.round(v + (to - v) * by).toString(16).padStart(2, "0"); }).join("")}`;

/** The starting fish in one color, shaded for fins, stripes, and belly. */
export function templateCells(color: string): (string | null)[] {
  const paint: Record<string, string | null> = {
    b: color, s: shade(color, 255, 0.72), f: shade(color, 0, 0.3), l: shade(color, 255, 0.34), w: "#ffffff", e: "#101214", ".": null,
  };
  return TEMPLATE.flatMap((row) => [...row].map((c) => paint[c] ?? null));
}

export function parsePatterns(raw: string | null | undefined): readonly FishPattern[] {
  let value: unknown;
  try { value = JSON.parse(raw ?? "[]"); } catch { return []; }
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>(), out: FishPattern[] = [];
  for (const item of value as unknown[]) {
    const r = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const id = r["id"], cells = r["cells"];
    if (typeof id !== "string" || id === "" || seen.has(id) || !Array.isArray(cells) || cells.length !== FISH_W * FISH_H || out.length >= MAX_PATTERNS) continue;
    const clean = (cells as unknown[]).map((c) => (isHex(c) ? (c as string).toLowerCase() : null));
    if (clean.every((c) => c === null)) continue;
    seen.add(id);
    out.push({ id, name: fishName(r["name"]), cells: clean });
  }
  return out;
}
export const fishName = (raw: unknown): string => (typeof raw === "string" && raw.trim() !== "" ? raw.trim().slice(0, NAME_MAX) : "Unnamed fish");

/** Runs of one color per row, as few rectangles as possible: [x, y, width, color]. */
export function fishRuns(cells: Cells, from = 0, to = FISH_W): [number, number, number, string][] {
  const runs: [number, number, number, string][] = [];
  for (let y = 0; y < FISH_H; y += 1) {
    for (let x = from; x < to; x += 1) {
      const color = cells[y * FISH_W + x] ?? null, last = runs.at(-1);
      if (color === null) continue;
      if (last !== undefined && last[1] === y && last[0] + last[2] === x && last[3] === color) last[2] += 1;
      else runs.push([x, y, 1, color]);
    }
  }
  return runs;
}

/** One observable store per window. */
export class FishStore {
  #current: readonly FishPattern[];
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  constructor(storage: Storage | null) { this.#storage = storage; this.#current = this.#read(); }
  get current(): readonly FishPattern[] { return this.#current; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  /** Adds a pattern, or replaces the one with its id. False when it is empty or the tank is full. */
  save(pattern: FishPattern): boolean {
    const known = this.#current.some((p) => p.id === pattern.id);
    if (pattern.cells.every((c) => c === null) || (!known && this.#current.length >= MAX_PATTERNS)) return false;
    this.#write(known ? this.#current.map((p) => (p.id === pattern.id ? pattern : p)) : [...this.#current, pattern]);
    return true;
  }
  remove(id: string): void { this.#write(this.#current.filter((p) => p.id !== id)); }
  /** Re-reads storage after another window changed it. */
  refresh(): void {
    const next = this.#read();
    if (JSON.stringify(next) === JSON.stringify(this.#current)) return;
    this.#current = next;
    this.#notify();
  }
  #read(): readonly FishPattern[] {
    try { return parsePatterns(this.#storage?.getItem(PATTERNS_KEY)); } catch { return []; }
  }
  #write(next: readonly FishPattern[]): void {
    this.#current = parsePatterns(JSON.stringify(next));
    try {
      if (this.#current.length === 0) this.#storage?.removeItem(PATTERNS_KEY);
      else this.#storage?.setItem(PATTERNS_KEY, JSON.stringify(this.#current));
    } catch { /* Kept for this run only. */ }
    this.#notify();
  }
  #notify(): void { for (const listener of this.#listeners) listener(); }
}

/** The window's one store. */
export const fishPatterns = new FishStore(browserStorage());
