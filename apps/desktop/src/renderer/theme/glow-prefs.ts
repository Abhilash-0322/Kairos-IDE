// KAI-352: Settings › Appearance › Pane highlight & glow.
// Replaces flat harsh outlines with selectable highlight styles that sit STRICTLY AROUND (outside)
// panes, cards, rows, and tabs — never bleeding into the interior content.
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

export type GlowStyleId =
  | "default"
  | "halo"
  | "horizon"
  | "underlight"
  | "spotlight"
  | "dotted"
  | "dashed"
  | "corners"
  | "double"
  | "liquid-metal";

export type GlowColorMode = "match" | "custom";

export interface GlowPrefs {
  /** "match" follows the Highlight color (--fq-accent); "custom" uses customColor. */
  colorMode: GlowColorMode;
  /** Chosen custom hex (#rrggbb) when colorMode === "custom", kept across switches. */
  customColor: string | null;
  /** Optional secondary color (#rrggbb) for dual-tone gradient glows; null derives a harmonious shift. */
  secondaryColor: string | null;
  /** Glow/highlight strength from 0 (off) to 200 (vivid), 100 = balanced. */
  intensity: number;
  /** Highlight border/light style, ordered: default, halo, horizon, underlight, spotlight, then borders. */
  style: GlowStyleId;
  /** Slight scale + vertical elevation on focused panes and selected cards. */
  paneLift: boolean;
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
  style: "default",
  paneLift: false,
  orchestratorPulse: true,
  dimInactive: false,
};

export interface GlowStyleOption {
  id: GlowStyleId;
  label: string;
  detail: string;
}

/** Exact requested order: default, halo, horizon, underlight, spotlight, then creative simple borders. */
export const GLOW_STYLES: readonly GlowStyleOption[] = [
  { id: "default", label: "Default", detail: "Classic crisp 1px highlight ring around the edge" },
  { id: "halo", label: "Halo", detail: "Smooth 360° gradient aura strictly outside the pane" },
  { id: "horizon", label: "Horizon", detail: "Sleek illuminated bar glowing beneath the bottom edge" },
  { id: "underlight", label: "Underlight", detail: "Soft desk-lamp glow cast downward underneath the pane" },
  { id: "spotlight", label: "Spotlight", detail: "Crisp outer rim with a deep directional cast glow" },
  { id: "dotted", label: "Dotted", detail: "Minimal spaced dotted frame around the outer edge" },
  { id: "dashed", label: "Dashed", detail: "Clean blueprint-style dashed outline around the edge" },
  { id: "corners", label: "Corners", detail: "Subtle corner brackets framing the four outer corners" },
  { id: "double", label: "Double", detail: "Refined double hairline outer frame with an air gap" },
  { id: "liquid-metal", label: "Liquid Metal", detail: "Soft silver light from under the pane, with a trace of rainbow, drifting very slowly" },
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

/** Swatches offered when choosing a dedicated glow color (system hues plus Ice & Pearl). */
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

/** Derives a harmonious secondary hue stop in OKLCH for gradient outer glows. */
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
    && a.orchestratorPulse === b.orchestratorPulse
    && a.dimInactive === b.dimInactive;
}

export function mergeGlowPrefs(current: GlowPrefs, patch: Partial<GlowPrefs>): GlowPrefs {
  return parseGlowPrefs(JSON.stringify({ ...current, ...patch }));
}

const pct = (value: number): string => `${Math.max(0, Math.min(100, Math.round(value * 10) / 10))}%`;

/**
 * Builds the CSS custom properties for one appearance mode (dark or light).
 * Every shadow and outline is strictly OUTER (zero inset blur, zero background-image bleed).
 */
export function glowTokensFor(prefs: GlowPrefs, mode: Mode): Record<string, string> {
  const scale = prefs.intensity / 100;
  const dark = mode === "dark";
  const baseExpr = prefs.colorMode === "custom" && prefs.customColor !== null ? prefs.customColor : "var(--fq-accent)";
  const secondaryExpr = prefs.secondaryColor !== null
    ? prefs.secondaryColor
    : prefs.colorMode === "custom" && prefs.customColor !== null
      ? deriveSecondaryGlow(prefs.customColor, mode)
      : "color-mix(in srgb, var(--fq-accent) 72%, #7dd3fc)";

  const mix = (expr: string, a: number) => `color-mix(in srgb, ${expr} ${pct(a * 100)}, transparent)`;

  const ringA = Math.min(0.92, (dark ? 0.48 : 0.42) * scale);
  const nearA = Math.min(0.75, (dark ? 0.34 : 0.26) * scale);
  const farA = Math.min(0.50, (dark ? 0.20 : 0.15) * scale);
  const secA = Math.min(0.46, (dark ? 0.18 : 0.13) * scale);
  const tabA = Math.min(0.90, (dark ? 0.52 : 0.44) * scale);
  const liftShadow = prefs.paneLift && scale > 0
    ? (dark ? "0 8px 22px -2px rgba(0, 0, 0, 0.42)" : "0 6px 16px -2px rgba(0, 0, 0, 0.14)")
    : "0 0 0 transparent";

  const cRing = mix(baseExpr, ringA);
  const cNear = mix(baseExpr, nearA);
  const cFar = mix(baseExpr, farA);
  const cSec = mix(secondaryExpr, secA);
  const cTab = mix(baseExpr, tabA);

  // Orchestrator colors always derive from --sv-orchestrator so it visually anchors to QChat.
  const orch = "var(--sv-orchestrator, var(--fq-accent))";
  const orchScale = Math.max(0.45, scale);
  const orchRim = mix(orch, Math.min(0.95, (dark ? 0.68 : 0.56) * orchScale));
  const orchNear = mix(orch, Math.min(0.78, (dark ? 0.40 : 0.30) * orchScale));
  const orchFar = mix(orch, Math.min(0.48, (dark ? 0.24 : 0.17) * orchScale));
  const orchDim = mix(orch, Math.min(0.30, (dark ? 0.15 : 0.11) * orchScale));

  const blurNear = Math.round(7 + 7 * Math.min(1.6, scale));
  const blurFar = Math.round(14 + 14 * Math.min(1.6, scale));
  const dropY = Math.round(4 + 4 * Math.min(1.4, scale));

  let shadow = "none";
  let shadowSoft = "none";
  let shadowCard = "none";
  let outline = "none";
  let outlineOffset = "0px";
  let orchShadow = `0 0 0 1px ${mix(orch, 0.45)}`;
  let orchShadowDim = orchShadow;

  if (scale <= 0) {
    shadow = "none";
    shadowSoft = "none";
    shadowCard = "none";
  } else {
    switch (prefs.style) {
      case "default":
        // Classic crisp 1px outer ring (zero glow, zero bleed).
        shadow = `0 0 0 1px ${cRing}, ${liftShadow}`;
        shadowSoft = `0 0 0 1px ${mix(baseExpr, ringA * 0.72)}`;
        shadowCard = shadow;
        orchShadow = `0 0 0 1.5px ${orchRim}, ${liftShadow}`;
        orchShadowDim = `0 0 0 1px ${orchDim}, ${liftShadow}`;
        break;
      case "halo":
        // Even 360° gradient aura strictly outside the box.
        shadow = `0 0 0 1px ${mix(baseExpr, ringA * 0.7)}, 0 0 ${blurNear}px 1px ${cNear}, 0 0 ${blurFar}px 2px ${cFar}, 0 0 ${Math.round(blurFar * 1.1)}px 0px ${cSec}, ${liftShadow}`;
        shadowSoft = `0 0 0 1px ${mix(baseExpr, ringA * 0.52)}, 0 0 ${Math.round(blurNear * 0.75)}px 0px ${mix(baseExpr, nearA * 0.85)}, 0 0 ${Math.round(blurFar * 0.6)}px 0px ${cSec}`;
        shadowCard = `0 0 0 1px ${mix(baseExpr, ringA * 0.62)}, 0 0 9px 0px ${cNear}, 0 0 14px -2px ${cSec}, ${liftShadow}`;
        orchShadow = `0 0 0 1.5px ${orchRim}, 0 0 ${blurNear + 2}px 1px ${orchNear}, 0 0 ${blurFar + 4}px 2px ${orchFar}, ${liftShadow}`;
        orchShadowDim = `0 0 0 1px ${orchDim}, 0 0 ${blurNear}px 0px ${orchDim}, ${liftShadow}`;
        break;
      case "horizon":
        // Sleek illuminated bar glowing strictly BELOW the bottom outer edge (zero inward bleed).
        shadow = `0 2.5px 0 0 ${cRing}, 0 ${dropY + 2}px ${blurNear}px -1px ${cNear}, 0 ${dropY + 5}px ${blurFar}px -3px ${cSec}, ${liftShadow}`;
        shadowSoft = `0 2px 0 0 ${mix(baseExpr, ringA * 0.85)}, 0 4px ${Math.round(blurNear * 0.8)}px -2px ${mix(baseExpr, nearA * 0.85)}`;
        shadowCard = `0 2.5px 0 0 ${cRing}, 0 5px 10px -2px ${cNear}, 0 8px 14px -4px ${cSec}, ${liftShadow}`;
        orchShadow = `0 3px 0 0 ${orchRim}, 0 ${dropY + 2}px ${blurNear + 2}px -1px ${orchNear}, 0 ${dropY + 6}px ${blurFar + 2}px -2px ${orchFar}, ${liftShadow}`;
        orchShadowDim = `0 2px 0 0 ${orchDim}, 0 ${dropY}px ${Math.round(blurNear * 0.7)}px -3px ${orchDim}, ${liftShadow}`;
        break;
      case "underlight":
        // Soft directional desk-lamp glow cast strictly underneath & slightly outward below the box.
        shadow = `0 1px 0 0 ${mix(baseExpr, ringA * 0.55)}, 0 ${dropY + 2}px ${blurNear + 2}px -1px ${cNear}, 0 ${dropY + 7}px ${blurFar + 4}px -2px ${cFar}, 0 ${dropY + 4}px ${blurFar}px -3px ${cSec}, ${liftShadow}`;
        shadowSoft = `0 ${Math.max(3, dropY - 1)}px ${Math.round(blurNear * 0.9)}px -2px ${mix(baseExpr, nearA * 0.9)}, 0 ${dropY + 2}px ${Math.round(blurFar * 0.6)}px -3px ${cSec}`;
        shadowCard = `0 1px 0 0 ${mix(baseExpr, ringA * 0.45)}, 0 5px 10px -2px ${cNear}, 0 9px 14px -4px ${cSec}, ${liftShadow}`;
        orchShadow = `0 1.5px 0 0 ${orchRim}, 0 ${dropY + 2}px ${blurNear + 3}px -1px ${orchNear}, 0 ${dropY + 8}px ${blurFar + 6}px -2px ${orchFar}, ${liftShadow}`;
        orchShadowDim = `0 1px 0 0 ${orchDim}, 0 ${dropY}px ${Math.round(blurNear * 0.7)}px -2px ${orchDim}, ${liftShadow}`;
        break;
      case "spotlight":
        // Crisp outer rim + deep directional back-drop aura (strictly outside, zero interior fill).
        shadow = `0 0 0 1.5px ${cRing}, 0 0 4px 0px ${cRing}, 0 ${dropY}px ${blurFar + 2}px 0px ${cNear}, 0 -2px ${Math.round(blurNear * 0.8)}px -1px ${cSec}, ${liftShadow}`;
        shadowSoft = `0 0 0 1px ${mix(baseExpr, ringA * 0.85)}, 0 2px ${Math.round(blurNear * 0.8)}px -1px ${cNear}`;
        shadowCard = `0 0 0 1.5px ${cRing}, 0 4px 12px -1px ${cNear}, 0 -1px 6px -2px ${cSec}, ${liftShadow}`;
        orchShadow = `0 0 0 2px ${orchRim}, 0 0 6px 0px ${orchRim}, 0 ${dropY}px ${blurFar + 4}px 1px ${orchNear}, ${liftShadow}`;
        orchShadowDim = `0 0 0 1.5px ${orchDim}, 0 ${dropY}px ${blurNear}px -2px ${orchDim}, ${liftShadow}`;
        break;
      case "dotted":
        outline = `2px dotted ${cRing}`;
        outlineOffset = "2px";
        shadow = liftShadow;
        shadowSoft = `0 0 0 1.5px ${mix(baseExpr, ringA * 0.7)}`;
        shadowCard = liftShadow;
        orchShadow = `0 0 0 1.5px ${orchRim}, 0 0 ${blurNear}px 0px ${orchNear}, ${liftShadow}`;
        orchShadowDim = `0 0 0 1px ${orchDim}, ${liftShadow}`;
        break;
      case "dashed":
        outline = `1.5px dashed ${cRing}`;
        outlineOffset = "2px";
        shadow = liftShadow;
        shadowSoft = `0 0 0 1px ${mix(baseExpr, ringA * 0.7)}`;
        shadowCard = liftShadow;
        orchShadow = `0 0 0 1.5px ${orchRim}, 0 0 ${blurNear}px 0px ${orchNear}, ${liftShadow}`;
        orchShadowDim = `0 0 0 1px ${orchDim}, ${liftShadow}`;
        break;
      case "liquid-metal": {
        // The light itself is a masked ring in liquid-metal.css; this is only its quiet edge.
        const edge = (a: number) => `rgba(${dark ? "214, 218, 224" : "92, 98, 108"}, ${Math.round(Math.min(0.8, a * scale) * 100) / 100})`;
        shadow = `0 0 0 1px ${edge(0.3)}, ${liftShadow}`;
        shadowSoft = `0 0 0 1px ${edge(0.34)}`;
        shadowCard = shadow;
        orchShadow = `0 0 0 1.5px ${orchRim}, 0 0 ${blurNear}px 0px ${orchNear}, ${liftShadow}`;
        orchShadowDim = `0 0 0 1px ${orchDim}, ${liftShadow}`;
        break;
      }
      case "corners":
        // Drawn cleanly outside via ::before corner brackets in CSS; shadow holds lift only.
        shadow = liftShadow;
        shadowSoft = `0 0 0 1px ${mix(baseExpr, ringA * 0.65)}`;
        shadowCard = liftShadow;
        orchShadow = `0 0 0 1px ${orchRim}, 0 0 ${blurNear}px 0px ${orchNear}, ${liftShadow}`;
        orchShadowDim = `0 0 0 1px ${orchDim}, ${liftShadow}`;
        break;
      case "double":
        // Double outer hairline frame with a crisp air gap matching the window background.
        shadow = `0 0 0 1px ${mix(baseExpr, ringA * 0.68)}, 0 0 0 3px var(--fq-bg), 0 0 0 4px ${cRing}, ${liftShadow}`;
        shadowSoft = `0 0 0 1px ${mix(baseExpr, ringA * 0.55)}, 0 0 0 2.5px var(--fq-bg), 0 0 0 3.5px ${mix(baseExpr, ringA * 0.8)}`;
        shadowCard = `0 0 0 1px ${mix(baseExpr, ringA * 0.65)}, 0 0 0 3px var(--fq-sidebar-bg), 0 0 0 4px ${cRing}, ${liftShadow}`;
        orchShadow = `0 0 0 1px ${orchRim}, 0 0 0 3px var(--fq-bg), 0 0 0 4.5px ${orchRim}, 0 0 ${blurNear}px 2px ${orchDim}, ${liftShadow}`;
        orchShadowDim = `0 0 0 1px ${orchDim}, 0 0 0 3px var(--fq-bg), 0 0 0 4px ${orchDim}, ${liftShadow}`;
        break;
    }
  }

  return {
    "--fq-metal-light": prefs.style === "liquid-metal" ? String(Math.round(Math.min(1, 0.72 * scale) * 100) / 100) : "0",
    "--fq-metal-bright": dark ? "1" : "1.65",
    "--fq-glow-color": baseExpr,
    "--fq-glow-secondary": secondaryExpr,
    "--fq-glow-scale": String(Math.round(scale * 100) / 100),
    "--fq-glow-rim": cRing,
    "--fq-glow-shadow": shadow,
    "--fq-glow-shadow-card": shadowCard,
    "--fq-glow-shadow-soft": shadowSoft,
    "--fq-glow-outline": outline,
    "--fq-glow-outline-offset": outlineOffset,
    "--fq-glow-shadow-tab": scale <= 0 ? `inset 0 -1.5px 0 ${rgba("#808080", 0.35)}` : `inset 0 -2px 0 ${cTab}`,
    "--fq-glow-shadow-edge": scale <= 0 ? "none" : `inset 2px 0 0 ${cRing}`,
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

/** Attributes placed on <html> so CSS toggles border mode, lift, pulse, and dim cleanly. */
export function glowAttributes(prefs: GlowPrefs): Record<string, string | null> {
  return {
    "data-glow-style": prefs.style,
    "data-glow-lift": prefs.paneLift && prefs.intensity > 0 ? "on" : null,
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
