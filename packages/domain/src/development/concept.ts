// KAI-110 Kairos departure (the maintainer, 2026-12-02, canvas feedback on the Process prototype):
// "concept declaration was intended to be a recording of the user's brainstorming and initial
// prompts, simple prompts that are extracted, not processed". concept.md is therefore built by
// extraction only: the user's own typed prompts, copied verbatim, appended in time order. No
// model reads or rewrites them. Existing file content (including the owner's own notes and edits)
// is never changed; new entries are appended after it, and each entry carries its text's SHA-256
// so a rerun never records the same prompt twice.
//
// Browser-safe and pure: kairosd supplies the prompts (user_prompts rows, task launch prompts,
// or Focus Queue task initial prompts on import) and writes the file.
import { joinDisplayParts } from "../format-status.js";

/** One prompt as the user typed it. */
export interface ConceptPrompt {
  /** Hex SHA-256 of the UTF-8 text (user_prompts.sha256). */
  sha256: string;
  /** The prompt exactly as typed. Never trimmed or normalized. */
  text: string;
  /** ISO 8601 time the prompt was received. */
  receivedAt: string;
  /** The task key the prompt belongs to (KAI-001), when known. */
  taskKey?: string;
  /** Where it was typed: a provider name, "new task", or "focus queue". */
  source: string;
  /** The capture shortened it (user_prompts.truncated). */
  truncated?: boolean;
}

export const CONCEPT_FILE_NAME = "concept.md";
const MARKER = /<!-- kairos:prompt ([0-9a-f]{64}) -->/g;

/**
 * The prompts that belong in the concept record: each task's first prompt (its initial prompt),
 * plus every prompt of the tasks linked to the concept step (the brainstorm). Time order.
 */
export function selectConceptPrompts(prompts: readonly ConceptPrompt[], conceptTaskKeys: Iterable<string>): ConceptPrompt[] {
  const concept = new Set([...conceptTaskKeys].map((k) => k.toUpperCase()));
  const ordered = [...prompts].sort(byTime);
  const firstOfTask = new Set<string>();
  const seen = new Set<string>();
  const out: ConceptPrompt[] = [];
  for (const prompt of ordered) {
    const key = prompt.taskKey?.toUpperCase();
    const initial = key !== undefined && !firstOfTask.has(key);
    if (key !== undefined) firstOfTask.add(key);
    if (!(initial || (key !== undefined && concept.has(key)))) continue;
    if (seen.has(prompt.sha256)) continue;
    seen.add(prompt.sha256);
    out.push(prompt);
  }
  return out;
}

/** The SHA-256 of every prompt already recorded in a concept file. */
export function recordedPromptHashes(markdown: string): Set<string> {
  return new Set([...markdown.matchAll(MARKER)].map((m) => m[1]!));
}

/** A new concept record: a heading and what the file is, then the entries. */
export function conceptRecordHeader(projectName: string): string {
  return [
    `# Concept: ${projectName}`,
    "",
    "Your brainstorm, recorded: the prompts and notes you gave, extracted word for word, not rewritten.",
    "Kairos appends each new prompt below in time order. Add your own notes anywhere; recorded entries are never changed.",
    "",
    "## Recorded prompts",
    "",
  ].join("\n");
}

/**
 * Appends the prompts not yet recorded, verbatim, after the existing content. Returns the new
 * text and how many entries were added; `added === 0` means the caller should not write.
 */
export function appendConceptPrompts(
  existing: string | null,
  prompts: readonly ConceptPrompt[],
  projectName: string,
): { markdown: string; added: number } {
  const base = existing !== null && existing.length > 0 ? existing : conceptRecordHeader(projectName);
  const recorded = recordedPromptHashes(base);
  const fresh = [...prompts].sort(byTime).filter((p) => {
    if (recorded.has(p.sha256)) return false;
    recorded.add(p.sha256);
    return true;
  });
  // No new prompt: nothing to write. A missing file stays missing rather than becoming an empty record.
  if (fresh.length === 0) return { markdown: base, added: 0 };
  let out = base.endsWith("\n") ? base : `${base}\n`;
  for (const prompt of fresh) out += `\n${entry(prompt)}`;
  return { markdown: out, added: fresh.length };
}

function entry(prompt: ConceptPrompt): string {
  const parts = [formatTime(prompt.receivedAt), prompt.taskKey, prompt.source].filter((p): p is string => p !== undefined && p !== "");
  const fence = "`".repeat(Math.max(3, longestRun(prompt.text, "`") + 1));
  const body = prompt.text.endsWith("\n") ? prompt.text : `${prompt.text}\n`;
  const lines = [
    `### ${joinDisplayParts(parts)}`,
    `<!-- kairos:prompt ${prompt.sha256} -->`,
    `${fence}text`,
    `${body}${fence}`,
  ];
  if (prompt.truncated) lines.push("", "_Cut at Kairos's prompt capture limit._");
  return `${lines.join("\n")}\n`;
}

function longestRun(text: string, ch: string): number {
  let best = 0;
  let run = 0;
  for (const c of text) {
    run = c === ch ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

/** `2026-12-02 17:38 UTC`: fixed zone so the record never depends on the reader's clock. */
function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function byTime(a: ConceptPrompt, b: ConceptPrompt): number {
  return a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0;
}
