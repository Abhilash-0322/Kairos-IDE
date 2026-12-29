// KAI-352: Settings › Appearance › Style › Dark Water. Four waters under flat panes:
//   hadal   black water, white and gray highlight (the default)
//   abyss   deep navy with one thin line of light
//   lagoon  dark teal with a few points of light
//   sand    light warm sand with subtle sunlit water shadows (adjustable sand color)
// Kept per device, like surface-style.ts. While Dark Water is the style, this module writes one
// stylesheet with its tokens; water-layer.ts draws the water behind the shell. appearance-boot.ts
// forces dark for hadal/abyss/lagoon and light for sand while the style is on.
import {
  browserStorage, documentRoot, documentSink, hexToOklch, isHex, neutralTokens, oklchToHex, rgba,
  type Mode, type NeutralTokens, type Root, type Storage, type StyleSink,
} from "./background-theme.js";
import { contrast, highlightTokens } from "./highlight-color.js";

export type WaterThemeId = "hadal" | "abyss" | "lagoon" | "sand";
export type WaterMotion = "still" | "calm" | "alive";
export const WATER_MOTIONS: readonly WaterMotion[] = ["still", "calm", "alive"];
export const WATER_MOTION_LABELS: Readonly<Record<WaterMotion, string>> = { still: "Still", calm: "Calm", alive: "Alive" };

export type WaterTheme = {
  id: WaterThemeId; label: string; detail: string;
  polarity: Mode;
  /** The base surface that panes, cards, and terminals step from. */
  pane: string;
  /** The water itself, and the light/shadow tint in it. */
  water: string; light: string;
  /** Strength of the light/shadow pattern, 0 to 1. */
  pattern: number;
  /** The highlight used while "Match highlight to the water" is on. */
  highlight: string;
  /** The color of a splash's bright side. */
  splash: string;
};

export const DEFAULT_SAND_COLOR = "#ebe1ce";
export const SAND_COLORS: readonly { label: string; color: string }[] = [
  { label: "Warm sand", color: "#ebe1ce" },
  { label: "Chalk white", color: "#f3f1ec" },
  { label: "Sea salt", color: "#e6efec" },
  { label: "Shell blush", color: "#efe6e9" },
];

export const WATER_THEMES: readonly WaterTheme[] = [
  { id: "hadal", label: "Hadal Black", detail: "Black water with a white and gray highlight", polarity: "dark", pane: "#101011", water: "#030304", light: "#8b9095", pattern: 0.15, highlight: "#d4d6d9", splash: "#e4e7ea" },
  { id: "abyss", label: "Abyssal Trench", detail: "Deep navy with one thin line of light", polarity: "dark", pane: "#0f1012", water: "#0a1120", light: "#2b8f98", pattern: 0.16, highlight: "#6c9cff", splash: "#b9d3ff" },
  { id: "lagoon", label: "Bioluminescent Lagoon", detail: "Dark teal with a few points of light", polarity: "dark", pane: "#0f1111", water: "#04262f", light: "#24cdbd", pattern: 0.2, highlight: "#35dcc6", splash: "#b4fff2" },
  { id: "sand", label: "Warm Sand", detail: "Light warm sand with very subtle water shadows", polarity: "light", pane: "#f5efe2", water: DEFAULT_SAND_COLOR, light: "#9a8668", pattern: 0.11, highlight: "#6d5538", splash: "#ffffff" },
];
export const waterThemeById = (id: unknown): WaterTheme | undefined => WATER_THEMES.find((t) => t.id === id);

export type WaterPrefs = {
  theme: WaterThemeId;
  /** "Darker, less water" (0 to 100) on dark waters; subtle shadow strength on Warm Sand. */
  depth: number;
  /** Ambient drift of the water caustics/motes (stopped by Reduce Motion). */
  motion: WaterMotion;
  /** Adjustable water color used by Warm Sand. */
  sandColor: string;
  /** Panes and terminals let the water show through, at `paneOpacity` (10 to 100). */
  glass: boolean;
  paneOpacity: number;
  splash: boolean;
  /** Allow splashes when clicking over panes/cards/terminals; false restricts splashes to open water. */
  splashOverPanes: boolean;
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
  theme: "hadal", depth: 0, motion: "calm", sandColor: DEFAULT_SAND_COLOR,
  glass: false, paneOpacity: 65, splash: true, splashOverPanes: true, matchHighlight: true, wake: true,
  fish: false, fishColor: "#ff7a3c", pixelFish: false,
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
  const motion = typeof r["motion"] === "string" && (WATER_MOTIONS as readonly string[]).includes(r["motion"])
    ? r["motion"] as WaterMotion
    : d.motion;
  return {
    theme: waterThemeById(r["theme"])?.id ?? d.theme,
    depth: num(r["depth"], d.depth, 0, 100),
    motion,
    sandColor: isHex(r["sandColor"]) ? (r["sandColor"] as string).toLowerCase() : d.sandColor,
    glass: flag(r["glass"], d.glass),
    paneOpacity: num(r["paneOpacity"], d.paneOpacity, 10, 100),
    splash: flag(r["splash"], d.splash),
    splashOverPanes: flag(r["splashOverPanes"], d.splashOverPanes),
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

/** Polarity of the active water theme: light for Warm Sand, dark for the other three. */
export const waterPolarity = (prefs: WaterPrefs): Mode => (waterThemeById(prefs.theme) ?? WATER_THEMES[0]!).polarity;

/** Keeps a custom sand color in a soft light range so dark ink stays crisp and legible. */
function sandPaneBase(sandHex: string): string {
  const { L, C, h } = hexToOklch(sandHex);
  return oklchToHex({ L: Math.min(0.97, Math.max(0.88, L + 0.035)), C: Math.min(0.035, C * 0.65), h });
}

/** Derives a subtle darker shadow hue from the sand color for light-mode water caustics. */
export function waterShadowColor(sandHex: string): string {
  const { L, C, h } = hexToOklch(sandHex);
  return oklchToHex({ L: Math.max(0.45, L - 0.30), C: Math.min(0.06, C * 1.15 + 0.008), h });
}

/** The opaque neutral tokens. Dark waters step up from charcoal; Warm Sand steps gently on light sand with guaranteed contrast. */
export function waterTokens(prefs: WaterPrefs): NeutralTokens {
  const theme = waterThemeById(prefs.theme) ?? WATER_THEMES[0]!;
  if (theme.polarity === "light") {
    const base = neutralTokens(sandPaneBase(prefs.sandColor));
    const water = waterColor(prefs);
    const grounds = [base.bg, base.surface, base["surface-2"], water];
    const lch = hexToOklch(base["text-muted"]);
    let muted = base["text-muted"];
    let L = lch.L;
    while (grounds.some((g) => contrast(muted, g) < 4.65) && L > 0.1) {
      L = Math.max(0.1, L - 0.015);
      muted = oklchToHex({ ...lch, L });
    }
    return { ...base, "text-muted": muted, "agent-idle": muted, "priority-low": muted };
  }
  return neutralTokens(darken(theme.pane, (prefs.depth / 100) * 0.6));
}

/** The water's background color after depth/shadow adjustment. */
export const waterColor = (prefs: WaterPrefs): string => {
  const theme = waterThemeById(prefs.theme) ?? WATER_THEMES[0]!;
  if (theme.polarity === "light") {
    const { L, C, h } = hexToOklch(prefs.sandColor);
    return oklchToHex({ L: Math.max(0.80, Math.min(0.96, L - (prefs.depth / 100) * 0.04)), C: Math.min(0.06, C), h });
  }
  return darken(theme.water, prefs.depth / 100);
};

const SEE_THROUGH = ["sidebar-bg", "surface", "surface-2", "surface-hover", "surface-sunken"] as const;

export function waterCss(prefs: WaterPrefs): string {
  const theme = waterThemeById(prefs.theme) ?? WATER_THEMES[0]!;
  const polarity = theme.polarity;
  const t = waterTokens(prefs);
  const { "chrome-solid": solidChrome, ...tokens } = t;
  const fx = polarity === "light"
    ? Math.round((0.55 + (prefs.depth / 100) * 0.75) * 100) / 100
    : Math.round((1 - prefs.depth / 100) * 100) / 100;
  const vars: Record<string, string> = {
    ...tokens,
    ...(prefs.matchHighlight ? highlightTokens(theme.highlight, polarity, { bg: t.bg, surface: t["surface-2"] }) : {}),
    "water-color": waterColor(prefs),
    "water-fx": String(fx),
    "water-line": rgba(polarity === "light" ? waterShadowColor(prefs.sandColor) : theme.splash, polarity === "light" ? 0.14 : 0.1),
    "water-chrome": rgba(solidChrome, 0.55),
    "water-float": t.surface,
    "water-pane": rgba(t.bg, prefs.paneOpacity / 100),
  };
  const text = (values: Record<string, string>) => Object.entries(values).map(([k, v]) => `--fq-${k}: ${v};`).join(" ");
  // Four :roots outrank the background's and the highlight's sheets in either appearance.
  const rules = [`:root:root:root:root[data-style="dark-water"] { color-scheme: ${polarity}; ${text(vars)} }`];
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
      if (this.#active) {
        this.#root?.setAttribute(
          "data-water-theme",
          `${p.theme} ${p.depth} ${p.motion} ${p.theme === "sand" ? p.sandColor : "dark"} ${p.glass ? `glass-${p.paneOpacity}` : "solid"} ${p.matchHighlight ? "matched" : "own"}`,
        );
      } else this.#root?.removeAttribute("data-water-theme");
    } catch { /* No document. */ }
    for (const listener of this.#listeners) listener();
  }
}

/** The window's one store. */
export const waterPrefs = new WaterStore(browserStorage(), documentRoot(), documentSink("kairos-water-theme"));
