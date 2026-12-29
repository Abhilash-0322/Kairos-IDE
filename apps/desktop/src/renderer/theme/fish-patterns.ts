// KAI-352: the top-down fish of Dark Water (both higher-def pixel and smooth), and the ones a person
// paints. A pixel pattern is a 36x23 grid of hex colors; a smooth pattern is a PNG painted onto the
// classic curved silhouette. Each saved pattern is one fish in the water, under the name it was given.
import { browserStorage, isHex, type Storage } from "./background-theme.js";

export const FISH_W = 36;
export const FISH_H = 23;
/** The columns that wag: the tail is on the left, the fish faces right. */
export const FISH_TAIL = 10;
export const MAX_PATTERNS = 12;
export const NAME_MAX = 24;
export const PATTERNS_KEY = "kairos.appearance.fish";
export const MAX_IMAGE_CHARS = 120_000;

/** Smooth top-down fish silhouette geometry, shared by FishStudio and water-layer.ts. */
export const SMOOTH_W = 72;
export const SMOOTH_H = 38;
export const SMOOTH_ORIGIN_X = 38;
export const SMOOTH_ORIGIN_Y = 19;
export const SMOOTH_HINGE_X = 24;
export const SMOOTH_HINGE_Y = 19;
export const SMOOTH_TAIL_PATH = "M25 19C17 16 10 9 1 10 7 16 7 22 1 28 10 29 17 22 25 19Z";
export const SMOOTH_FINS_PATH = "M51 13C47 5 39 1 34 3 38 7 41 10 43 12ZM51 25C47 33 39 37 34 35 38 31 41 28 43 26Z";
export const SMOOTH_BODY_PATH = "M69 19C62 10 43 9 27 15.4L21 19 27 22.6C43 29 62 28 69 19Z";

export type FishMode = "pixel" | "smooth";
export type Cells = readonly (string | null)[];
export type FishPattern = {
  id: string;
  name: string;
  mode?: FishMode;
  cells: Cells;
  image?: string;
};

/* Top-down koi template (36x23, symmetric around row 11, facing right):
   b body, d dorsal ridge, s koi saddle marking, f pectoral/tail fins, w eye glint, e pupil. */
const TOP_HALF = [
  "....................................",
  "..............fff...................",
  "..............fffff.................",
  "...............ffffff...............",
  ".ff.............ffffff..............",
  "..fff............ffffff.............",
  "..fffff........bbbbbbbbbb...........",
  "...ffffff....bbbbbbbbbbbbbbb........",
  "....ffffff.bbbbbbbsssbbbbbbbbb......",
  ".....fffffbbbssbbbsssbbbbbsbbewb....",
  "......fffbbbbssbbbsssbbbbbsbbbbbbb..",
  ".......ffbbddssdddsssdddddsddbbbbbb.",
];
const TEMPLATE = [...TOP_HALF, ...TOP_HALF.slice(0, -1).reverse()];

const shade = (hex: string, to: number, by: number) =>
  `#${[1, 3, 5].map((i) => { const v = parseInt(hex.slice(i, i + 2), 16); return Math.round(v + (to - v) * by).toString(16).padStart(2, "0"); }).join("")}`;

/** The starting top-down pixel fish in one color, shaded for fins, dorsal ridge, and koi markings. */
export function templateCells(color: string): (string | null)[] {
  const safe = isHex(color) ? color : "#ff7a3c";
  const paint: Record<string, string | null> = {
    b: safe,
    d: shade(safe, 0, 0.2),
    s: shade(safe, 255, 0.72),
    f: shade(safe, 0, 0.28),
    w: "#ffffff",
    e: "#101214",
    ".": null,
  };
  return TEMPLATE.flatMap((row) => [...row].map((c) => paint[c] ?? null));
}

const SAFE_PNG_URL = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
export const isSafeFishImage = (value: unknown): value is string =>
  typeof value === "string" && value.length > 32 && value.length <= MAX_IMAGE_CHARS && SAFE_PNG_URL.test(value);

/** Renders the classic top-down smooth koi template onto a 2D canvas context in `SMOOTH_W x SMOOTH_H` units. */
export function drawSmoothTemplate(ctx: CanvasRenderingContext2D, color: string): void {
  const safe = isHex(color) ? color : "#ff7a3c";
  const finColor = shade(safe, 0, 0.24);
  const dorsal = shade(safe, 0, 0.16);
  const spot = shade(safe, 255, 0.72);
  ctx.save();
  // Base clipped silhouette
  const drawPath = (d: string) => {
    const p = new Path2D(d);
    ctx.fill(p);
  };
  ctx.fillStyle = finColor;
  drawPath(SMOOTH_TAIL_PATH);
  drawPath(SMOOTH_FINS_PATH);
  ctx.fillStyle = safe;
  drawPath(SMOOTH_BODY_PATH);
  // Subtle dorsal ridge
  ctx.fillStyle = dorsal;
  ctx.beginPath();
  ctx.ellipse(44, SMOOTH_ORIGIN_Y, 16, 1.4, 0, 0, Math.PI * 2);
  ctx.fill();
  // Classic koi saddle markings
  ctx.fillStyle = spot;
  for (const [cx, rx, ry] of [[35, 3.6, 4.2], [46, 5.2, 5.8], [58, 3.2, 4.0]] as const) {
    ctx.beginPath();
    ctx.ellipse(cx, SMOOTH_ORIGIN_Y, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  // Eyes near the head
  for (const dir of [-1, 1] as const) {
    ctx.fillStyle = "#101214";
    ctx.beginPath();
    ctx.arc(60.5, SMOOTH_ORIGIN_Y + dir * 4.2, 1.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(61.1, SMOOTH_ORIGIN_Y + dir * 4.3, 0.45, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

export const patternMode = (p: Pick<FishPattern, "mode">): FishMode => (p.mode === "smooth" ? "smooth" : "pixel");

export function parsePatterns(raw: string | null | undefined): readonly FishPattern[] {
  let value: unknown;
  try { value = JSON.parse(raw ?? "[]"); } catch { return []; }
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>(), out: FishPattern[] = [];
  for (const item of value as unknown[]) {
    if (out.length >= MAX_PATTERNS) break;
    const r = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const id = r["id"];
    if (typeof id !== "string" || id === "" || seen.has(id)) continue;
    if (r["mode"] === "smooth") {
      if (!isSafeFishImage(r["image"])) continue;
      seen.add(id);
      out.push({ id, name: fishName(r["name"]), mode: "smooth", cells: [], image: r["image"] });
      continue;
    }
    const cells = r["cells"];
    if (!Array.isArray(cells) || cells.length !== FISH_W * FISH_H) continue;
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

const isPatternValid = (pattern: FishPattern): boolean =>
  patternMode(pattern) === "smooth"
    ? isSafeFishImage(pattern.image)
    : pattern.cells.length === FISH_W * FISH_H && pattern.cells.some((c) => c !== null);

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
    if (!isPatternValid(pattern) || (!known && this.#current.length >= MAX_PATTERNS)) return false;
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
