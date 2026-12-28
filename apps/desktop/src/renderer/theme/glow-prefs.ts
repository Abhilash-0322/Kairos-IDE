// KAI-352: Settings › Appearance › Pane glow. Replaces flat 1px highlight borders with a subtle
// directional gradient glow (as if light glows softly underneath focused/selected panes, cards,
// tabs, and the Orchestrator's active pane), plus optional lighting and elevation cues.
//
// Per-device like surface-style.ts and highlight-color.ts (stored under kairos.appearance.glow).
// Writes a scoped <style id="kairos-glow-prefs"> sheet (CSP style-src 'self' safe) and sets
// data-glow-* attributes on <html> so CSS rules in theme/no-outlines.css and component sheets
// adapt instantaneously across dark and light appearances.
import {
  browserStorage, documentRoot, documentSink, hexToOklch, isHex, oklchToHex, rgba,
  type Mode, type Root, type Storage, type StyleSink,
} from "./background-theme.js";
import { HIGHLIGHT_PRESETS } from "./highlight-color.js";

export type GlowStyleId = "underlight" | "halo" | "horizon" | "spotlight";
export type GlowColorMode = "match" | "custom";

export interface GlowPrefs {
  /** "match" follows the Highlight color (--fq-accent); "custom" uses customColor (or presetColor). */
  colorMode: GlowColorMode;
  /** Chosen custom hex (#rrggbb) when colorMode === "custom", kept across switches like HighlightStore. */
  customColor: string | null;
  /** Optional secondary color (#rrggbb) for dual-tone gradient glows; null derives a harmonious shift. */
  secondaryColor: string | null;
  /** Glow strength from 0 (off) to 200 (vivid), 100 = balanced subtle under-light. */
  intensity: number;
  /** Light geometry around/underneath highlighted surfaces. */
  style: GlowStyleId;
  /** Slight scale + vertical elevation on focused panes and selected cards. */
  paneLift: boolean;
  /** Soft inner gradient wash inside highlighted cards, tabs, and panes. */
  innerWash: boolean;
  /** Gentle ambient breathing pulse on the pane the Orchestrator is watching. */
  orchestratorPulse: boolean;
  /** Softly dim unfocused Supervise panes so the active task/agent stands out clearly. */
  dimInactive: boolean;
}

export const GLOW_KEY = "kairos.appearance.glow";
export const GLOW_INTENSITY_MIN = 0;
export const GLOW_INTENSITY_MAX = 200;

export const DEFAULT_GLOW_PREFS: GlowPrefs = {
  colorMode: "match",
  customColor: null,
  secondaryColor: null,
  intensity: 100,
  style: "underlight",
  paneLift: true,
  innerWash: true,
  orchestratorPulse: true,
  dimInactive: false,
};

export interface GlowStyleOption {
  id: GlowStyleId;
  label: string;
  detail: string;
}

export const GLOW_STYLES: readonly GlowStyleOption[] = [
  { id: "underlight", label: "Underlight", detail: "Soft light glowing underneath the bottom edge of panes and cards" },
  { id: "halo", label: "Halo", detail: "Even gradient aura diffused gently around all four edges" },
  { id: "horizon", label: "Horizon", detail: "Crisp illuminated bottom strip that fades softly upward" },
  { id: "spotlight", label: "Spotlight", detail: "Deep ambient rim with a subtle backlight wash inside the pane" },
];

export interface GlowIntensityPreset {
  label: string;
  value: number;
}

export const GLOW_INTENSITY_PRESETS: readonly GlowIntensityPreset[] = [
  { label: "Off", value: 0 },
  { label: "Subtle", value: 55 },
  { label: "Balanced", value: 100 },
  { label: "Vivid", value: 155 },
];

/** Swatches offered when choosing a dedicated glow color (the system hues plus Soft Ice). */
export interface GlowColorPreset {
  id: string;
  label: string;
  hex: string;
}

export const GLOW_COLOR_PRESETS: readonly GlowColorPreset[] = [
  ...HIGHLIGHT_PRESETS.filter((p) => p.id !== "graphite").map((p) => ({ id: p.id, label: p.label, hex: p.dark })),
  { id: "ice", label: "Ice", hex: "#7dd3fc" },
  { id: "pearl", label: "Pearl", hex: "#e2e8f0" },
];

const clampIntensity = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_GLOW_PREFS.intensity;
  return Math.max(GLOW_INTENSITY_MIN, Math.min(GLOW_INTENSITY_MAX, Math.round(value)));
};

const isGlowStyle = (value: unknown): value is GlowStyleId =>
  typeof value === "string" && GLOW_STYLES.some((s) => s.id === value);

/** Derives a harmonious secondary hue stop in OKLCH for gradient under-lighting. */
export function deriveSecondaryGlow(baseHex: string, mode: Mode): string {
  const lch = hexToOklch(baseHex);
  const shiftedHue = (lch.h + 34) % 360;
  const targetL = mode === "dark" ? Math.min(0.86, lch.L + 0.08) : Math.max(0.38, lch.L - 0.04);
  const targetC = Math.min(0.24, Math.max(0.06, lch.C * 0.92));
  return oklchToHex({ L: targetL, C: targetC, h: shiftedHue });
}

/** Validates a stored JSON blob; malformed fields gracefully fall back to defaults. */
export function parseGlowPrefs(raw: string | null | undefined): GlowPrefs {
  if (typeof raw !== "string" || raw === "") return DEFAULT_GLOW_PREFS;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return DEFAULT_GLOW_PREFS; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return DEFAULT_GLOW_PREFS;
  const r = parsed as Record<string, unknown>;
  const customColor = isHex(r["customColor"]) ? (r["customColor"] as string).toLowerCase() : null;
  const secondaryColor = isHex(r["secondaryColor"]) ? (r["secondaryColor"] as string).toLowerCase() : null;
  const colorMode: GlowColorMode = r["colorMode"] === "custom" && customColor !== null ? "custom" : "match";
  return {
    colorMode,
    customColor,
    secondaryColor,
    intensity: clampIntensity(r["intensity"]),
    style: isGlowStyle(r["style"]) ? r["style"] : DEFAULT_GLOW_PREFS.style,
    paneLift: typeof r["paneLift"] === "boolean" ? r["paneLift"] : DEFAULT_GLOW_PREFS.paneLift,
    innerWash: typeof r["innerWash"] === "boolean" ? r["innerWash"] : DEFAULT_GLOW_PREFS.innerWash,
    orchestratorPulse: typeof r["orchestratorPulse"] === "boolean" ? r["orchestratorPulse"] : DEFAULT_GLOW_PREFS.orchestratorPulse,
    dimInactive: typeof r["dimInactive"] === "boolean" ? r["dimInactive"] : DEFAULT_GLOW_PREFS.dimInactive,
  };
}

export function sameGlowPrefs(a: GlowPrefs, b: GlowPrefs): boolean {
  return a.colorMode === b.colorMode
    && a.customColor === b.customColor
    && a.secondaryColor === b.secondaryColor
    && a.intensity === b.intensity
    && a.style === b.style
    && a.paneLift === b.paneLift
    && a.innerWash === b.innerWash
    && a.orchestratorPulse === b.orchestratorPulse
    && a.dimInactive === b.dimInactive;
}

export function mergeGlowPrefs(current: GlowPrefs, patch: Partial<GlowPrefs>): GlowPrefs {
  return parseGlowPrefs(JSON.stringify({ ...current, ...patch }));
}

const pct = (value: number): string => `${Math.max(0, Math.min(100, Math.round(value * 10) / 10))}%`;

/** Builds the CSS custom properties for one appearance mode (dark or light). */
export function glowTokensFor(prefs: GlowPrefs, mode: Mode): Record<string, string> {
  const scale = prefs.intensity / 100;
  const dark = mode === "dark";
  const baseExpr = prefs.colorMode === "custom" && prefs.customColor !== null ? prefs.customColor : "var(--fq-accent)";
  const secondaryExpr = prefs.secondaryColor !== null
    ? prefs.secondaryColor
    : prefs.colorMode === "custom" && prefs.customColor !== null
      ? deriveSecondaryGlow(prefs.customColor, mode)
      : "color-mix(in srgb, var(--fq-accent) 72%, #7dd3fc)";

  // Scale alphas safely so 100% is a refined under-light and 200% stays crisp without washing out text.
  const rimA = Math.min(0.82, (dark ? 0.34 : 0.28) * scale);
  const nearA = Math.min(0.68, (dark ? 0.28 : 0.22) * scale);
  const farA = Math.min(0.42, (dark ? 0.16 : 0.13) * scale);
  const secA = Math.min(0.38, (dark ? 0.14 : 0.10) * scale);
  const washA = prefs.innerWash ? Math.min(0.28, (dark ? 0.13 : 0.08) * scale) : 0;
  const tabA = Math.min(0.85, (dark ? 0.42 : 0.34) * scale);
  const liftShadow = prefs.paneLift && scale > 0
    ? (dark ? "0 6px 18px rgba(0, 0, 0, 0.34)" : "0 5px 14px rgba(0, 0, 0, 0.10)")
    : "0 0 0 transparent";

  const mix = (expr: string, a: number) => `color-mix(in srgb, ${expr} ${pct(a * 100)}, transparent)`;
  const cRim = mix(baseExpr, rimA);
  const cNear = mix(baseExpr, nearA);
  const cFar = mix(baseExpr, farA);
  const cSec = mix(secondaryExpr, secA);
  const cWash = mix(baseExpr, washA);
  const cWashSec = mix(secondaryExpr, washA * 0.72);
  const cTab = mix(baseExpr, tabA);
  const cTabSoft = mix(secondaryExpr, tabA * 0.42);
  const cRimInset = mix(baseExpr, Math.min(0.55, rimA * 0.65));

  // Orchestrator colors always derive from --sv-orchestrator so it visually anchors to QChat.
  const orchRim = mix("var(--sv-orchestrator, var(--fq-accent))", Math.min(0.9, (dark ? 0.62 : 0.5) * Math.max(0.35, scale)));
  const orchNear = mix("var(--sv-orchestrator, var(--fq-accent))", Math.min(0.7, (dark ? 0.36 : 0.28) * Math.max(0.35, scale)));
  const orchFar = mix("var(--sv-orchestrator, var(--fq-accent))", Math.min(0.45, (dark ? 0.22 : 0.16) * Math.max(0.35, scale)));
  const orchDim = mix("var(--sv-orchestrator, var(--fq-accent))", Math.min(0.28, (dark ? 0.14 : 0.10) * Math.max(0.35, scale)));

  const blurNear = Math.round(6 + 8 * Math.min(1.6, scale));
  const blurFar = Math.round(14 + 16 * Math.min(1.6, scale));
  const dropY = Math.round(3 + 4 * Math.min(1.4, scale));

  let shadow: string;
  let shadowSoft: string;
  let gradient: string;
  let floorGradient: string;
  let orchShadow: string;
  let orchShadowDim: string;

  if (scale <= 0) {
    shadow = "none";
    shadowSoft = "none";
    gradient = "none";
    floorGradient = "none";
    orchShadow = `0 0 0 1px ${mix("var(--sv-orchestrator, var(--fq-accent))", 0.38)}`;
    orchShadowDim = orchShadow;
  } else if (prefs.style === "halo") {
    shadow = `0 0 0 1px ${cRimInset}, 0 0 ${blurNear}px ${cNear}, 0 0 ${blurFar}px ${cFar}, 0 0 ${Math.round(blurFar * 1.15)}px -2px ${cSec}, ${liftShadow}`;
    shadowSoft = `0 0 0 1px ${mix(baseExpr, rimA * 0.45)}, 0 0 ${Math.round(blurNear * 0.85)}px ${mix(baseExpr, nearA * 0.78)}, 0 0 ${Math.round(blurFar * 0.7)}px -2px ${cSec}`;
    gradient = `radial-gradient(ellipse 90% 90% at 50% 50%, ${cWash}, ${cWashSec} 45%, transparent 82%)`;
    floorGradient = `radial-gradient(ellipse 80% 70% at 50% 50%, ${cNear}, ${cSec} 52%, transparent 80%)`;
    orchShadow = `0 0 0 1px ${orchRim}, 0 0 ${Math.round(blurNear * 1.2)}px ${orchNear}, 0 0 ${Math.round(blurFar * 1.15)}px ${orchFar}, ${liftShadow}`;
    orchShadowDim = `0 0 0 1px ${orchDim}, 0 0 ${blurNear}px ${orchDim}, ${liftShadow}`;
  } else if (prefs.style === "horizon") {
    shadow = `inset 0 -2px 0 ${cRim}, inset 0 -10px 18px -10px ${cNear}, 0 ${dropY + 1}px ${blurNear}px -2px ${cNear}, 0 ${dropY + 4}px ${blurFar}px -4px ${cSec}, ${liftShadow}`;
    shadowSoft = `inset 0 -1.5px 0 ${mix(baseExpr, rimA * 0.85)}, 0 ${Math.max(2, dropY - 1)}px ${Math.round(blurNear * 0.8)}px -2px ${mix(baseExpr, nearA * 0.82)}`;
    gradient = `linear-gradient(0deg, ${cWash} 0%, ${cWashSec} 22%, transparent 62%)`;
    floorGradient = `linear-gradient(90deg, transparent 0%, ${cRim} 22%, ${cSec} 78%, transparent 100%)`;
    orchShadow = `inset 0 -2.5px 0 ${orchRim}, inset 0 -14px 24px -10px ${orchNear}, 0 ${dropY + 2}px ${blurNear}px -2px ${orchNear}, 0 ${dropY + 5}px ${blurFar}px -3px ${orchFar}, ${liftShadow}`;
    orchShadowDim = `inset 0 -1.5px 0 ${orchDim}, 0 ${dropY}px ${Math.round(blurNear * 0.7)}px -3px ${orchDim}, ${liftShadow}`;
  } else if (prefs.style === "spotlight") {
    shadow = `inset 0 1px 0 ${mix(baseExpr, rimA * 0.3)}, inset 0 0 22px -6px ${cNear}, 0 ${dropY}px ${blurNear}px -2px ${cNear}, 0 0 ${blurFar}px -2px ${cFar}, ${liftShadow}`;
    shadowSoft = `inset 0 0 14px -5px ${mix(baseExpr, nearA * 0.9)}, 0 2px ${Math.round(blurNear * 0.8)}px -2px ${mix(baseExpr, nearA * 0.7)}`;
    gradient = `radial-gradient(ellipse 95% 85% at 50% 108%, ${cWash} 0%, ${cWashSec} 38%, transparent 78%)`;
    floorGradient = `radial-gradient(ellipse 88% 95% at 50% 100%, ${cNear} 0%, ${cSec} 45%, transparent 78%)`;
    orchShadow = `inset 0 0 28px -6px ${orchNear}, 0 ${dropY}px ${blurNear}px -1px ${orchNear}, 0 0 ${Math.round(blurFar * 1.1)}px -1px ${orchFar}, ${liftShadow}`;
    orchShadowDim = `inset 0 0 14px -6px ${orchDim}, 0 ${dropY}px ${blurNear}px -4px ${orchDim}, ${liftShadow}`;
  } else {
    // "underlight" (default): directional soft glow underneath the pane/box, crisp feathered top.
    shadow = `inset 0 -1px 0 ${mix(baseExpr, rimA * 0.82)}, 0 ${dropY}px ${blurNear}px -2px ${cNear}, 0 ${dropY + 5}px ${blurFar}px -3px ${cFar}, 0 ${dropY + 2}px ${Math.round(blurFar * 0.85)}px -4px ${cSec}, ${liftShadow}`;
    shadowSoft = `inset 0 -1px 0 ${mix(baseExpr, rimA * 0.48)}, 0 2px ${Math.round(blurNear * 0.8)}px -2px ${mix(baseExpr, nearA * 0.82)}, 0 5px ${Math.round(blurFar * 0.62)}px -4px ${cSec}`;
    gradient = `radial-gradient(ellipse 105% 75% at 50% 112%, ${cWash} 0%, ${cWashSec} 36%, transparent 72%)`;
    floorGradient = `radial-gradient(ellipse 85% 90% at 50% 100%, ${cNear} 0%, ${cSec} 45%, transparent 78%)`;
    orchShadow = `inset 0 -1.5px 0 ${orchRim}, 0 ${dropY}px ${blurNear}px -1px ${orchNear}, 0 ${dropY + 6}px ${Math.round(blurFar * 1.15)}px -3px ${orchFar}, 0 0 10px -2px ${orchDim}, ${liftShadow}`;
    orchShadowDim = `inset 0 -1px 0 ${orchDim}, 0 ${dropY}px ${Math.round(blurNear * 0.75)}px -3px ${orchDim}, ${liftShadow}`;
  }

  return {
    "--fq-glow-color": baseExpr,
    "--fq-glow-secondary": secondaryExpr,
    "--fq-glow-scale": String(Math.round(scale * 100) / 100),
    "--fq-glow-rim": cRimInset,
    "--fq-glow-shadow": shadow,
    "--fq-glow-shadow-soft": shadowSoft,
    "--fq-glow-shadow-tab": scale <= 0 ? `inset 0 -1.5px 0 ${rgba("#808080", 0.35)}` : `inset 0 -1.5px 0 ${cTab}, inset 0 -7px 10px -7px ${cTabSoft}`,
    "--fq-glow-shadow-edge": scale <= 0 ? "none" : `inset 2px 0 0 ${mix(baseExpr, rimA * 0.9)}, inset 10px 0 14px -10px ${cNear}`,
    "--fq-glow-gradient": gradient,
    "--fq-glow-floor": floorGradient,
    "--fq-glow-orchestrator-shadow": orchShadow,
    "--fq-glow-orchestrator-shadow-dim": orchShadowDim,
    "--fq-glow-focus-ring": scale <= 0 ? `0 0 0 1px ${mix(baseExpr, 0.38)}` : shadowSoft,
  };
}

const formatDecls = (tokens: Record<string, string>) =>
  Object.entries(tokens).map(([k, v]) => `${k}: ${v};`).join(" ");

/** Generates the scoped stylesheet for dark and light modes (matching highlightCss scoping). */
export function glowCss(prefs: GlowPrefs): string {
  const rules: string[] = [];
  for (const mode of ["dark", "light"] as const) {
    const body = formatDecls(glowTokensFor(prefs, mode));
    const other = mode === "dark" ? "light" : "dark";
    rules.push(`@media (prefers-color-scheme: ${mode}) { :root:root:not([data-theme="${other}"]) { ${body} } }`);
    rules.push(`:root:root[data-theme="${mode}"] { ${body} }`);
  }
  return rules.join("\n");
}

/** Attributes placed on <html> so CSS toggles lift, wash, pulse, and dim cleanly. */
export function glowAttributes(prefs: GlowPrefs): Record<string, string | null> {
  return {
    "data-glow-style": prefs.style,
    "data-glow-lift": prefs.paneLift && prefs.intensity > 0 ? "on" : null,
    "data-glow-wash": prefs.innerWash && prefs.intensity > 0 ? "on" : null,
    "data-glow-pulse": prefs.orchestratorPulse && prefs.intensity > 0 ? "on" : null,
    "data-glow-dim": prefs.dimInactive && prefs.intensity > 0 ? "on" : null,
  };
}

export function readGlowPrefs(storage: Pick<Storage, "getItem"> | null): GlowPrefs {
  try { return parseGlowPrefs(storage?.getItem(GLOW_KEY)); } catch { return DEFAULT_GLOW_PREFS; }
}

export class GlowStore {
  #current: GlowPrefs;
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  readonly #root: Root | null;
  readonly #sink: StyleSink | null;
  constructor(storage: Storage | null, root: Root | null, sink: StyleSink | null) {
    this.#storage = storage;
    this.#root = root;
    this.#sink = sink;
    this.#current = readGlowPrefs(storage);
  }
  get current(): GlowPrefs { return this.#current; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  apply(): void {
    try { this.#sink?.(glowCss(this.#current)); } catch { /* No document. */ }
    try {
      for (const [name, value] of Object.entries(glowAttributes(this.#current))) {
        if (value === null) this.#root?.removeAttribute(name);
        else this.#root?.setAttribute(name, value);
      }
    } catch { /* No document. */ }
  }
  update(patch: Partial<GlowPrefs>): void {
    const next = mergeGlowPrefs(this.#current, patch);
    if (sameGlowPrefs(next, this.#current)) return;
    this.#current = next;
    try {
      if (sameGlowPrefs(next, DEFAULT_GLOW_PREFS)) this.#storage?.removeItem(GLOW_KEY);
      else this.#storage?.setItem(GLOW_KEY, JSON.stringify(next));
    } catch { /* Applied for this run only. */ }
    this.apply();
    this.#notify();
  }
  reset(): void {
    this.update(DEFAULT_GLOW_PREFS);
  }
  refresh(): void {
    const next = readGlowPrefs(this.#storage);
    if (sameGlowPrefs(next, this.#current)) return;
    this.#current = next;
    this.apply();
    this.#notify();
  }
  #notify(): void { for (const listener of this.#listeners) listener(); }
}

/** The window's one glow-preferences store. */
export const glowPrefs = new GlowStore(browserStorage(), documentRoot(), documentSink("kairos-glow-prefs"));
