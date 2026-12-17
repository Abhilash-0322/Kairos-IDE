// KAI-110 lane 2: planning-phase guidelines, ported from Focus Queue's DevelopmentGuidelines.swift
// (KAI-016 → FOC-117). One format, generator prompt, self-check, and owner checklist per Planning
// file, bundled in packages/domain/development-guidelines/ and compiled in (guideline-files.ts).
// Experimental: a project opts in with `planningGuidelines` in development.json.
// kairosd installs read-only copies under `<support>/development-guidelines/`.
import { GUIDELINE_TEXTS } from "./guideline-files.js";

export const GUIDELINES_README = "README.md";

/** The bundled file names, sorted (README plus one guideline per Planning file). */
export const guidelineFileNames = (): string[] => Object.keys(GUIDELINE_TEXTS).sort();

/** A bundled guideline's text, or null when `name` is not one. */
export function guidelineText(name: string): string | null {
  return Object.hasOwn(GUIDELINE_TEXTS, name) ? GUIDELINE_TEXTS[name]! : null;
}

/** The text between "```text\n" and "\n```" after a "\n<heading>\n" line. */
export function textBlock(text: string, heading: string): string | null {
  const section = text.indexOf(`\n${heading}\n`);
  if (section < 0) return null;
  const open = text.indexOf("```text\n", section + heading.length + 2);
  if (open < 0) return null;
  const start = open + "```text\n".length;
  const close = text.indexOf("\n```", start);
  return close < 0 ? null : text.slice(start, close);
}

/** The README's shared conventions, which fill `{{CONVENTIONS}}` in every prompt. */
export function guidelineConventions(): string {
  const readme = guidelineText(GUIDELINES_README);
  return (readme === null ? null : textBlock(readme, "## Shared conventions")) ?? "";
}

/** A guideline's Prompt block with `{{CONVENTIONS}}` filled; other placeholders stay for the caller. */
export function guidelinePrompt(name: string): string | null {
  if (name === GUIDELINES_README) return null;
  const text = guidelineText(name);
  const block = text === null ? null : textBlock(text, "## Prompt");
  return block === null ? null : block.split("{{CONVENTIONS}}").join(guidelineConventions());
}
