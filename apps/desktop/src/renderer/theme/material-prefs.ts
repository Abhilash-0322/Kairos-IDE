// KAI-352: Settings › Appearance › Style › Cotton Letterpress and Smoked Jade. Each has one main
// color; from it comes a light and a dark background, which stands in for Settings › Background
// (BackgroundStore.setOverride) while the style is on, so text, terminals, and the highlight are
// fitted as for any background. This module also writes the texture and edge variables that
// material.css draws. Jade's veins and light are always green, whatever the main color.
import { browserStorage, documentSink, hexToOklch, isHex, oklchToHex, type BackgroundChoice, type Mode, type Storage, type StyleSink } from "./background-theme.js";

export type MaterialId = "letterpress" | "jade";
export type MaterialPrefs = Record<MaterialId, string>;
export const MATERIAL_KEY = "kairos.appearance.material";
export const DEFAULT_MATERIALS: MaterialPrefs = { letterpress: "#ece9e2", jade: "#2f6b4f" };
export const isMaterial = (id: string): id is MaterialId => id === "letterpress" || id === "jade";

export const MATERIAL_COLORS: Readonly<Record<MaterialId, readonly { label: string; color: string }[]>> = {
  letterpress: [
    { label: "Cotton", color: "#ece9e2" }, { label: "Rose", color: "#e6c4be" }, { label: "Sky", color: "#bfd0e2" },
    { label: "Sage", color: "#c3d3ba" }, { label: "Butter", color: "#ecdaa2" }, { label: "Slate", color: "#6b7785" },
  ],
  jade: [
    { label: "Jade", color: "#2f6b4f" }, { label: "Smoke", color: "#4a4f4d" }, { label: "Ink", color: "#24405e" },
    { label: "Plum", color: "#553560" }, { label: "Amber", color: "#7a5526" }, { label: "Bone", color: "#d2d0c2" },
  ],
};

/** The background a main color gives an appearance: its hue, at a lightness text reads on. */
export function materialBackground(color: string, mode: Mode): string {
  const { L, C, h } = hexToOklch(color);
  return oklchToHex(mode === "dark" ? { L: 0.165 + 0.085 * L, C: Math.min(C * 0.8, 0.026), h } : { L: 0.9 + 0.06 * L, C: Math.min(C * 0.8, 0.024), h });
}
export const materialChoice = (color: string): BackgroundChoice =>
  ({ preset: "custom", custom: { dark: materialBackground(color, "dark"), light: materialBackground(color, "light") } });

export function parseMaterials(raw: string | null | undefined): MaterialPrefs {
  let value: unknown = null;
  try { value = JSON.parse(raw ?? "null"); } catch { /* Defaults. */ }
  const r = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const color = (id: MaterialId) => (isHex(r[id]) ? (r[id] as string).toLowerCase() : DEFAULT_MATERIALS[id]);
  return { letterpress: color("letterpress"), jade: color("jade") };
}

// ---------------------------------------------------------------- textures: data URLs, painted once

const tile = (size: number, filter: string) =>
  `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><filter id="f" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">${filter}</filter><rect width="100%" height="100%" filter="url(#f)"/></svg>`)}")`;
const noise = (type: string, frequency: string, octaves: number, seed: number, matrix: string) =>
  `<feTurbulence type="${type}" baseFrequency="${frequency}" numOctaves="${octaves}" seed="${seed}" stitchTiles="stitch"/><feColorMatrix values="${matrix}"/>`;

/** Rag paper: fine tooth, then longer fibers. */
function paper(mode: Mode): string {
  const ink = mode === "dark" ? "0 0 0 0 1 0 0 0 0 .97 0 0 0 0 .9" : "0 0 0 0 .3 0 0 0 0 .26 0 0 0 0 .2";
  const [tooth, fiber] = mode === "dark" ? [".42 0 0 0 -.15", "0 0 0 -8 .5"] : [".62 0 0 0 -.2", "0 0 0 -8 .52"];
  return `${tile(420, noise("fractalNoise", ".72 .5", 4, 6, `${ink} ${tooth}`))}, ${tile(610, noise("turbulence", ".055 .021", 3, 17, `${ink} ${fiber}`))}`;
}
/** Jade: bright veins over slow green clouds. */
function stone(mode: Mode): string {
  const vein = mode === "dark" ? "0 0 0 0 .56 0 0 0 0 .84 0 0 0 0 .62" : "0 0 0 0 .1 0 0 0 0 .45 0 0 0 0 .29";
  const cloud = mode === "dark" ? "0 0 0 0 .13 0 0 0 0 .5 0 0 0 0 .32" : "0 0 0 0 .2 0 0 0 0 .62 0 0 0 0 .4";
  return `${tile(1100, noise("turbulence", ".0032 .0062", 3, 23, `${vein} 0 0 0 -6.5 ${mode === "dark" ? "1" : "1.05"}`))}, ${tile(1300, noise("fractalNoise", ".0028 .0045", 3, 9, `${cloud} 1.9 0 0 0 -.68`))}`;
}

type Look = { image: string; strength: number; light: string; edge: string; focus: string };
export function materialLook(id: MaterialId, mode: Mode): Look {
  const dark = mode === "dark";
  if (id === "letterpress") {
    return {
      image: paper(mode), strength: dark ? 0.55 : 0.8, light: "none",
      // Pressed in: shade under the top edge, a lit lip below the bottom one.
      edge: dark
        ? "inset 0 1.5px 3px rgba(0, 0, 0, 0.5), 0 1px 0 rgba(255, 250, 240, 0.08)"
        : "inset 0 1.5px 2.5px rgba(70, 58, 40, 0.3), 0 1px 0 rgba(255, 255, 255, 0.85)",
      focus: "0 0 0 transparent",
    };
  }
  return {
    image: stone(mode), strength: dark ? 0.5 : 0.42,
    light: `radial-gradient(70% 80% at 74% 104%, ${dark ? "rgba(150, 214, 140, 0.24)" : "rgba(74, 168, 112, 0.3)"}, transparent)`,
    edge: dark ? "inset 0 0 0 1px rgba(150, 220, 175, 0.1)" : "inset 0 0 0 1px rgba(30, 110, 72, 0.16)",
    // Lit from behind: the stone warms under the focused pane.
    focus: dark ? "0 5px 26px -2px rgba(140, 214, 150, 0.36)" : "0 5px 24px -2px rgba(40, 150, 92, 0.38)",
  };
}

/** Muted text, as the share of the text color over the background: 4.5:1 or better on any main color. */
export const MUTED_SHARE = 68;

export function materialCss(id: MaterialId): string {
  // Repeated :root: it must outrank every selector backgroundCss writes.
  const muted = `:root:root:root:root:root { --fq-text-muted: color-mix(in srgb, var(--fq-text) ${MUTED_SHARE}%, var(--fq-bg)); }`;
  return [muted, ...(["dark", "light"] as const).flatMap((mode) => {
    const look = materialLook(id, mode), other = mode === "dark" ? "light" : "dark";
    const body = `--fq-material-image: ${look.image}; --fq-material-strength: ${look.strength}; --fq-material-light: ${look.light}; --fq-material-edge: ${look.edge}; --fq-material-focus: ${look.focus};`;
    return [`@media (prefers-color-scheme: ${mode}) { :root:not([data-theme="${other}"]) { ${body} } }`, `:root[data-theme="${mode}"] { ${body} }`];
  })].join("\n");
}

/** One observable store per window. */
export class MaterialStore {
  #current: MaterialPrefs;
  #active: MaterialId | null = null;
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  readonly #sink: StyleSink | null;
  constructor(storage: Storage | null, sink: StyleSink | null) {
    this.#storage = storage;
    this.#sink = sink;
    this.#current = this.#read();
  }
  get current(): MaterialPrefs { return this.#current; }
  get active(): MaterialId | null { return this.#active; }
  /** The background the active style stands in with, or null. */
  get background(): BackgroundChoice | null { return this.#active === null ? null : materialChoice(this.#current[this.#active]); }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  setActive(id: MaterialId | null): void {
    if (this.#active === id) return;
    this.#active = id;
    try { this.#sink?.(id === null ? "" : materialCss(id)); } catch { /* No document. */ }
    this.#notify();
  }
  update(id: MaterialId, color: string): void {
    const next = parseMaterials(JSON.stringify({ ...this.#current, [id]: color }));
    if (next[id] === this.#current[id]) return;
    this.#current = next;
    try {
      if (next.letterpress === DEFAULT_MATERIALS.letterpress && next.jade === DEFAULT_MATERIALS.jade) this.#storage?.removeItem(MATERIAL_KEY);
      else this.#storage?.setItem(MATERIAL_KEY, JSON.stringify(next));
    } catch { /* Applied for this run only. */ }
    this.#notify();
  }
  /** Re-reads storage after another window changed it. */
  refresh(): void {
    const next = this.#read();
    if (next.letterpress === this.#current.letterpress && next.jade === this.#current.jade) return;
    this.#current = next;
    this.#notify();
  }
  #read(): MaterialPrefs {
    try { return parseMaterials(this.#storage?.getItem(MATERIAL_KEY)); } catch { return DEFAULT_MATERIALS; }
  }
  #notify(): void { for (const listener of this.#listeners) listener(); }
}

/** The window's one store. */
export const materialPrefs = new MaterialStore(browserStorage(), documentSink("kairos-material"));

/** Mounts the still texture behind the app while a material is on; Opaque backgrounds takes it away. */
export function startMaterialLayer(opaque: { readonly current: { opaque: boolean }; subscribe(listener: () => void): () => void }): () => void {
  if (typeof document === "undefined") return () => {};
  const root = document.documentElement, layer = document.createElement("div");
  layer.className = "km-layer";
  layer.setAttribute("aria-hidden", "true");
  const sync = () => {
    const id = opaque.current.opaque ? null : materialPrefs.active;
    if (id === null) { layer.remove(); root.removeAttribute("data-material"); return; }
    if (!layer.isConnected) document.body.prepend(layer);
    root.setAttribute("data-material", id);
  };
  const stops = [materialPrefs.subscribe(sync), opaque.subscribe(sync)];
  sync();
  return () => { for (const stop of stops) stop(); layer.remove(); root.removeAttribute("data-material"); };
}
