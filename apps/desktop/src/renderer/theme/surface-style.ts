// Settings › Appearance › Style: surface treatment layered over the chosen Background color.
// Keeps Liquid Glass independent from the color picker. KAI-352: Dark Water's own choices are in
// water-prefs.ts; Cotton Letterpress and Smoked Jade's main colors are in material-prefs.ts.
import { browserStorage, documentRoot, type Root, type Storage } from "./background-theme.js";

export type SurfaceStyleId = "standard" | "glass" | "dark-water" | "letterpress" | "jade";
export type SurfaceStylePreset = {
  id: SurfaceStyleId;
  label: string;
  detail: string;
  glass?: true;
};

export const STYLE_KEY = "kairos.appearance.style";
export const STYLE_ATTRIBUTE = "data-style";
export const DEFAULT_SURFACE_STYLE: SurfaceStyleId = "standard";

/** Surface styles shown in Settings › Appearance › Style. Add new styles here. */
export const SURFACE_STYLES: readonly SurfaceStylePreset[] = [
  { id: "standard", label: "Standard", detail: "Solid surface in your chosen background color" },
  { id: "glass", label: "Liquid Glass", detail: "See-through tinted glass over the apps behind", glass: true },
  { id: "dark-water", label: "Dark Water", detail: "Calm dark or sunlit sand water with ripples, splashes, and optional fish" },
  { id: "letterpress", label: "Cotton Letterpress", detail: "Panes pressed into thick rag paper, in a color you choose" },
  { id: "jade", label: "Smoked Jade", detail: "Polished stone lit from behind, with green veins" },
];

export const surfaceStyleById = (id: string): SurfaceStylePreset | undefined =>
  SURFACE_STYLES.find((style) => style.id === id);

export function parseSurfaceStyle(raw: string | null | undefined): SurfaceStyleId {
  if (raw === null || raw === undefined || raw === "") return DEFAULT_SURFACE_STYLE;
  return surfaceStyleById(raw)?.id ?? DEFAULT_SURFACE_STYLE;
}

export function readSurfaceStyle(storage: Pick<Storage, "getItem"> | null): SurfaceStyleId {
  try { return parseSurfaceStyle(storage?.getItem(STYLE_KEY)); } catch { return DEFAULT_SURFACE_STYLE; }
}

/** One observable store per window, mirroring BackgroundStore and HighlightStore. */
export class SurfaceStyleStore {
  #current: SurfaceStyleId;
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  readonly #root: Root | null;
  constructor(storage: Storage | null, root: Root | null) {
    this.#storage = storage;
    this.#root = root;
    this.#current = readSurfaceStyle(storage);
  }
  get current(): SurfaceStyleId { return this.#current; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  apply(): void {
    try {
      if (this.#current === DEFAULT_SURFACE_STYLE) this.#root?.removeAttribute(STYLE_ATTRIBUTE);
      else this.#root?.setAttribute(STYLE_ATTRIBUTE, this.#current);
    } catch { /* No document. */ }
  }
  update(next: SurfaceStyleId): void {
    if (next === this.#current) return;
    this.#current = next;
    try {
      if (next === DEFAULT_SURFACE_STYLE) this.#storage?.removeItem(STYLE_KEY);
      else this.#storage?.setItem(STYLE_KEY, next);
    } catch { /* Applied for this run only. */ }
    this.apply();
    for (const listener of this.#listeners) listener();
  }
  refresh(): void {
    const next = readSurfaceStyle(this.#storage);
    if (next === this.#current) return;
    this.#current = next;
    this.apply();
    for (const listener of this.#listeners) listener();
  }
}

/** The window's one surface-style store. */
export const surfaceStylePrefs = new SurfaceStyleStore(browserStorage(), documentRoot());
