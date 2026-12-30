// KAI-127 lane 2: Settings › Appearance (Focus Queue's appearance card: QueueSettingsView.swift
// appearanceTab, OpaqueBackgrounds.swift, and FocusQueueCore QueueAccentStyle). Three per-device
// choices, applied as attributes on <html> that theme/tokens.css reads:
//   data-theme   light | dark, absent for System (the OS appearance; the default)
//   data-accent  muted | pastel | monochrome, absent for Vibrant (the default palette)
//   data-opaque  "on" replaces translucent surfaces (--fq-chrome) with solid ones
// The theme shares the walkthrough's key (walkthrough/steps.ts APPEARANCE_KEY), so both pickers
// read and write one value. Open terminals restyle through watchAppTheme, which observes data-theme.
// Malformed or missing values read as the defaults, and storage errors never throw.

export type ThemeChoice = "system" | "light" | "dark";
/** Focus Queue's QueueAccentStyle, in its order; monochrome is shown as "No Color". */
export type AccentStyle = "muted" | "pastel" | "monochrome" | "vibrant";
export type AppearancePrefs = { theme: ThemeChoice; accent: AccentStyle; opaque: boolean };

export const THEME_CHOICES: readonly ThemeChoice[] = ["light", "dark", "system"];
export const ACCENT_STYLES: readonly AccentStyle[] = ["muted", "pastel", "monochrome", "vibrant"];
export const ACCENT_LABELS: Readonly<Record<AccentStyle, string>> = { muted: "Muted", pastel: "Pastel", monochrome: "No Color", vibrant: "Vibrant" };

/** The walkthrough's key: the same value, so the two pickers stay in step. */
export const THEME_KEY = "kairos.appearance";
export const ACCENT_KEY = "kairos.appearance.accent";
export const OPAQUE_KEY = "kairos.appearance.opaque";

/** System follows the OS (Kairos's behavior before KAI-127); Vibrant is Focus Queue's default. */
export const DEFAULT_APPEARANCE_PREFS: AppearancePrefs = { theme: "system", accent: "vibrant", opaque: false };

export const parseTheme = (raw: string | null | undefined): ThemeChoice => (raw === "light" || raw === "dark" ? raw : "system");
export const parseAccent = (raw: string | null | undefined): AccentStyle =>
  raw !== null && raw !== undefined && (ACCENT_STYLES as readonly string[]).includes(raw) ? raw as AccentStyle : "vibrant";
export const parseOpaque = (raw: string | null | undefined): boolean => raw === "on";

type ReadStorage = { getItem(key: string): string | null };
type Storage = ReadStorage & { setItem(key: string, value: string): void; removeItem(key: string): void };
type Root = { setAttribute(name: string, value: string): void; removeAttribute(name: string): void };

export function readAppearancePrefs(storage: ReadStorage | null): AppearancePrefs {
  const read = (key: string): string | null => {
    try { return storage?.getItem(key) ?? null; } catch { return null; }
  };
  return { theme: parseTheme(read(THEME_KEY)), accent: parseAccent(read(ACCENT_KEY)), opaque: parseOpaque(read(OPAQUE_KEY)) };
}

/** The <html> attributes for a choice; null removes the attribute. */
export function appearanceAttributes(prefs: AppearancePrefs): Record<"data-theme" | "data-accent" | "data-opaque", string | null> {
  return {
    "data-theme": prefs.theme === "system" ? null : prefs.theme,
    "data-accent": prefs.accent === "vibrant" ? null : prefs.accent,
    "data-opaque": prefs.opaque ? "on" : null,
  };
}

export function applyAppearancePrefs(prefs: AppearancePrefs, root: Root | null): void {
  if (root === null) return;
  try {
    for (const [name, value] of Object.entries(appearanceAttributes(prefs))) {
      if (value === null) root.removeAttribute(name);
      else root.setAttribute(name, value);
    }
  } catch { /* No document: nothing to style. */ }
}

/** Writes each choice; a default removes its key, so storage holds only real choices. */
function save(storage: Storage | null, prefs: AppearancePrefs): void {
  const write = (key: string, value: string | null) => {
    try {
      if (value === null) storage?.removeItem(key);
      else storage?.setItem(key, value);
    } catch { /* Applied for this run only. */ }
  };
  // The walkthrough reads only light or dark, so "system" may be stored or absent; store it, as it does.
  write(THEME_KEY, prefs.theme);
  write(ACCENT_KEY, prefs.accent === "vibrant" ? null : prefs.accent);
  write(OPAQUE_KEY, prefs.opaque ? "on" : null);
}

const same = (a: AppearancePrefs, b: AppearancePrefs) => a.theme === b.theme && a.accent === b.accent && a.opaque === b.opaque;

/** One observable store per window, for useSyncExternalStore. */
export class AppearanceStore {
  #current: AppearancePrefs;
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  readonly #root: Root | null;
  #forced: "dark" | "light" | null = null;
  constructor(storage: Storage | null, root: Root | null) {
    this.#storage = storage;
    this.#root = root;
    this.#current = readAppearancePrefs(storage);
  }
  get current(): AppearancePrefs { return this.#current; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  /** Puts the current choice on <html>. */
  apply(): void {
    applyAppearancePrefs(this.#forced === null ? this.#current : { ...this.#current, theme: this.#forced }, this.#root);
  }
  /** KAI-352: a style with a fixed polarity draws dark or light; the saved choice stays as it was. */
  force(theme: "dark" | "light" | null): void {
    if (this.#forced === theme) return;
    this.#forced = theme;
    this.apply();
  }
  update(patch: Partial<AppearancePrefs>): void {
    const next: AppearancePrefs = {
      theme: parseTheme(patch.theme ?? this.#current.theme),
      accent: parseAccent(patch.accent ?? this.#current.accent),
      opaque: patch.opaque ?? this.#current.opaque,
    };
    if (same(next, this.#current)) return;
    this.#current = next;
    save(this.#storage, next);
    this.apply();
    this.#notify();
  }
  /** Re-reads storage: another window, or the walkthrough, changed it. Applies and notifies on a change. */
  refresh(): void {
    const next = readAppearancePrefs(this.#storage);
    if (same(next, this.#current)) return;
    this.#current = next;
    this.apply();
    this.#notify();
  }
  #notify(): void { for (const listener of this.#listeners) listener(); }
}

function browserStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

function documentRoot(): Root | null {
  try { return typeof document === "undefined" ? null : document.documentElement; } catch { return null; }
}

/** The window's one store. */
export const appearancePrefs = new AppearanceStore(browserStorage(), documentRoot());
