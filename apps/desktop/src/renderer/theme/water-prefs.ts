// KAI-352: Settings › Appearance › Style › Dark Water. Three waters under flat gray panes:
//   hadal   black water, white and gray highlight (the default)
//   abyss   deep navy with one thin line of light
//   lagoon  dark teal with a few points of light
// Kept per device, like surface-style.ts. While Dark Water is the style, this module writes one
// stylesheet with its tokens; water-layer.ts draws the water behind the shell. The water is dark
// in both appearances, so appearance-boot.ts forces the dark theme for as long as it is on.
import {
  browserStorage, documentRoot, documentSink, isHex, neutralTokens, rgba, type NeutralTokens, type Root, type Storage, type StyleSink,
} from "./background-theme.js";
import { highlightTokens } from "./highlight-color.js";

export type WaterThemeId = "hadal" | "abyss" | "lagoon";
export type WaterTheme = {
  id: WaterThemeId; label: string; detail: string;
  /** The gray that panes, cards, and terminals step up from. */
  pane: string;
  /** The water itself, and the light in it. */
  water: string; light: string;
  /** Strength of the light pattern, 0 to 1. */
  pattern: number;
  /** The highlight used while "Match highlight to the water" is on. */
  highlight: string;
  /** The color of a splash's bright side. */
  splash: string;
};

export const WATER_THEMES: readonly WaterTheme[] = [
  { id: "hadal", label: "Hadal Black", detail: "Black water with a white and gray highlight", pane: "#101011", water: "#030304", light: "#8b9095", pattern: 0.15, highlight: "#d4d6d9", splash: "#e4e7ea" },
  { id: "abyss", label: "Abyssal Trench", detail: "Deep navy with one thin line of light", pane: "#0f1012", water: "#0a1120", light: "#2b8f98", pattern: 0.16, highlight: "#6c9cff", splash: "#b9d3ff" },
  { id: "lagoon", label: "Bioluminescent Lagoon", detail: "Dark teal with a few points of light", pane: "#0f1111", water: "#04262f", light: "#24cdbd", pattern: 0.2, highlight: "#35dcc6", splash: "#b4fff2" },
];
export const waterThemeById = (id: unknown): WaterTheme | undefined => WATER_THEMES.find((t) => t.id === id);

export type WaterPrefs = {
  theme: WaterThemeId;
  /** "Darker, less water", 0 to 100: darkens the panes and the water, and fades the light in it. */
  depth: number;
  /** Panes let the water show through, at `paneOpacity` (10 to 100). */
  glass: boolean;
  paneOpacity: number;
  splash: boolean;
  /** Use the water's own highlight instead of Settings › Highlight color. */
  matchHighlight: boolean;
  /** Bioluminescent Lagoon: algae light up where the cursor moves. */
  wake: boolean;
  fish: boolean;
  fishColor: string;
  /** Pixel fish: the painted ones (fish-patterns.ts), or templates in `fishColor`. */
  pixelFish: boolean;
};

export const WATER_KEY = "kairos.appearance.water";
export const DEFAULT_WATER: WaterPrefs = {
  theme: "hadal", depth: 0, glass: false, paneOpacity: 80, splash: true, matchHighlight: true, wake: true, fish: false, fishColor: "#ff7a3c", pixelFish: false,
};
export const FISH_COLORS: readonly { label: string; color: string }[] = [
  { label: "Koi orange", color: "#ff7a3c" }, { label: "Pearl", color: "#e6eaee" }, { label: "Gold", color: "#efb63a" },
  { label: "Crimson", color: "#d8383f" }, { label: "Cyan", color: "#3fcfe0" }, { label: "Violet", color: "#977aff" },
];

/** Every field checked on its own, so one bad value never drops the rest. */
export function normalizeWater(raw: unknown): WaterPrefs {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_WATER;
  const num = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.round(Math.min(max, Math.max(min, value))) : fallback;
  const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
  return {
    theme: waterThemeById(r["theme"])?.id ?? d.theme,
    depth: num(r["depth"], d.depth, 0, 100),
    glass: flag(r["glass"], d.glass),
    paneOpacity: num(r["paneOpacity"], d.paneOpacity, 10, 100),
    splash: flag(r["splash"], d.splash),
    matchHighlight: flag(r["matchHighlight"], d.matchHighlight),
    wake: flag(r["wake"], d.wake),
    fish: flag(r["fish"], d.fish),
    pixelFish: flag(r["pixelFish"], d.pixelFish),
    fishColor: isHex(r["fishColor"]) ? (r["fishColor"] as string).toLowerCase() : d.fishColor,
  };
}
export function parseWater(raw: string | null | undefined): WaterPrefs {
  if (typeof raw !== "string" || raw === "") return DEFAULT_WATER;
  try { return normalizeWater(JSON.parse(raw)); } catch { return DEFAULT_WATER; }
}
const same = (a: WaterPrefs, b: WaterPrefs) => (Object.keys(DEFAULT_WATER) as (keyof WaterPrefs)[]).every((k) => a[k] === b[k]);

const darken = (hex: string, by: number) =>
  `#${[1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - by)).toString(16).padStart(2, "0")).join("")}`;

/** The opaque neutral tokens. The darkest setting keeps a trace of gray, so panes never vanish into the water. */
export function waterTokens(prefs: WaterPrefs): NeutralTokens {
  const theme = waterThemeById(prefs.theme) ?? WATER_THEMES[0]!;
  return neutralTokens(darken(theme.pane, (prefs.depth / 100) * 0.6));
}

/** The water's color after "Darker, less water". */
export const waterColor = (prefs: WaterPrefs) => darken((waterThemeById(prefs.theme) ?? WATER_THEMES[0]!).water, prefs.depth / 100);

const SEE_THROUGH = ["sidebar-bg", "surface", "surface-2", "surface-hover", "surface-sunken"] as const;

export function waterCss(prefs: WaterPrefs): string {
  const theme = waterThemeById(prefs.theme) ?? WATER_THEMES[0]!;
  const t = waterTokens(prefs);
  const { "chrome-solid": solidChrome, ...tokens } = t;
  const vars: Record<string, string> = {
    ...tokens,
    ...(prefs.matchHighlight ? highlightTokens(theme.highlight, "dark", { bg: t.bg, surface: t["surface-2"] }) : {}),
    "water-color": waterColor(prefs),
    "water-fx": String(Math.round((1 - prefs.depth / 100) * 100) / 100),
    "water-line": rgba(theme.splash, 0.1),
    "water-chrome": rgba(solidChrome, 0.55),
    "water-float": t.surface,
    "water-pane": rgba(t.bg, prefs.paneOpacity / 100),
  };
  const text = (values: Record<string, string>) => Object.entries(values).map(([k, v]) => `--fq-${k}: ${v};`).join(" ");
  // Four :roots outrank the background's and the highlight's sheets in either appearance.
  const rules = [`:root:root:root:root[data-style="dark-water"] { color-scheme: dark; ${text(vars)} }`];
  if (prefs.glass) {
    const alpha = prefs.paneOpacity / 100;
    const clear = Object.fromEntries(SEE_THROUGH.map((k) => [k, rgba(t[k], alpha)]));
    rules.push(`:root:root:root:root[data-style="dark-water"][data-water="on"]:not([data-opaque="on"]) { ${text({ ...clear, "glass-terminal": String(Math.min(0.99, alpha)) })} }`);
  }
  rules.push(`:root:root:root:root[data-style="dark-water"][data-opaque="on"] { --fq-chrome: ${solidChrome}; }`);
  return rules.join("\n");
}

/** One observable store per window. It writes its sheet only while Dark Water is the style. */
export class WaterStore {
  #current: WaterPrefs;
  #active = false;
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  readonly #root: Root | null;
  readonly #sink: StyleSink | null;
  constructor(storage: Storage | null, root: Root | null, sink: StyleSink | null) {
    this.#storage = storage;
    this.#root = root;
    this.#sink = sink;
    this.#current = this.#read();
  }
  get current(): WaterPrefs { return this.#current; }
  get active(): boolean { return this.#active; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  setActive(on: boolean): void {
    if (this.#active === on) return;
    this.#active = on;
    this.#changed();
  }
  update(patch: Partial<WaterPrefs>): void {
    const next = normalizeWater({ ...this.#current, ...patch });
    if (same(next, this.#current)) return;
    this.#current = next;
    try {
      if (same(next, DEFAULT_WATER)) this.#storage?.removeItem(WATER_KEY);
      else this.#storage?.setItem(WATER_KEY, JSON.stringify(next));
    } catch { /* Applied for this run only. */ }
    this.#changed();
  }
  /** Re-reads storage after another window changed it. */
  refresh(): void {
    const next = this.#read();
    if (same(next, this.#current)) return;
    this.#current = next;
    this.#changed();
  }
  #read(): WaterPrefs {
    try { return parseWater(this.#storage?.getItem(WATER_KEY)); } catch { return DEFAULT_WATER; }
  }
  /** The sheet first, then the attribute, so terminals (watchAppTheme) read the new colors. */
  #changed(): void {
    const p = this.#current;
    try { this.#sink?.(this.#active ? waterCss(p) : ""); } catch { /* No document. */ }
    try {
      if (this.#active) this.#root?.setAttribute("data-water-theme", `${p.theme} ${p.depth} ${p.glass ? `glass-${p.paneOpacity}` : "solid"} ${p.matchHighlight ? "matched" : "own"}`);
      else this.#root?.removeAttribute("data-water-theme");
    } catch { /* No document. */ }
    for (const listener of this.#listeners) listener();
  }
}

/** The window's one store. */
export const waterPrefs = new WaterStore(browserStorage(), documentRoot(), documentSink("kairos-water-theme"));
