// KAI-154 (the maintainer, 2026-12-06): QChat's Orchestrator carries its own theme color (Settings ›
// Harness › QChat › Orchestrator color, kairosd's qchat.orchestrator.color), so it never reads as the
// App assistant. The color sets the accent family (--fq-accent and its text, soft, on-accent, and
// focus-ring tokens) inside the orchestrator panel only, derived as Appearance's highlight color is:
// the link color moves in lightness until it reads at 4.5:1 on the chosen background.
import { HIGHLIGHT_PRESETS, highlightTokens } from "../theme/highlight-color.js";
import { browserStorage, readBackground, tokensFor, type BackgroundChoice } from "../theme/background-theme.js";

/** The orchestrator panel's root, which the rules below scope to. */
export const ORCHESTRATOR_SCOPE = ".qchat.orchestrator";

/** The color swatches Settings offers: Appearance's highlight presets, Blue last (the app's own accent). */
export const ORCHESTRATOR_SWATCHES: readonly { label: string; color: string }[] = [
  ...HIGHLIGHT_PRESETS.filter((p) => p.id !== "blue").map((p) => ({ label: p.label, color: p.dark })),
  { label: "Blue", color: "#0a84ff" },
];

const declarations = (color: string, mode: "dark" | "light", background: BackgroundChoice): string => {
  const t = tokensFor(background, mode);
  return Object.entries(highlightTokens(color, mode, { bg: t.bg, surface: t.surface })).map(([k, v]) => `--fq-${k}: ${v};`).join(" ");
};

/** The stylesheet for one color: both appearances, scoped like Appearance's own rules. */
export function orchestratorCss(color: string, background: BackgroundChoice = readBackground(browserStorage())): string {
  const rules: string[] = [];
  for (const mode of ["dark", "light"] as const) {
    const body = declarations(color, mode, background);
    const other = mode === "dark" ? "light" : "dark";
    rules.push(`@media (prefers-color-scheme: ${mode}) { :root:not([data-theme="${other}"]) ${ORCHESTRATOR_SCOPE} { ${body} } }`);
    rules.push(`:root[data-theme="${mode}"] ${ORCHESTRATOR_SCOPE} { ${body} }`);
  }
  return rules.join("\n");
}
