// Focus Queue's built-in core agent prompts, ported for Kairos (KAI-103). The task placement prompt
// comes from ECCFocusQueue Scripts/focus_queue_placement.py (INSTRUCTIONS, RESPONSE_SCHEMA,
// SYSTEM_PROMPT, validated_reply) and the data extraction prompt from
// Scripts/focus_queue_extractor.py (INSTRUCTIONS, ATOM_SCHEMA, catalog_message, validate_atom).
// The texts are copied verbatim where Kairos runs the same step, except that KAI-240 made extraction
// tell one-time instructions from lasting ones; test/extraction-eval scores it with a real model. Kairos routes a launch to its
// task deterministically (M8 section 3.6), so the placement call here only names the work: it
// keeps Focus Queue's title, summary, and priority fields and drops taskID, confidence, and reason.

import { PROMPT_LIMIT, TITLE_LIMIT, AGENT_DESCRIPTION_LIMIT, type Catalog, type CatalogTask } from "@kairos/domain/builtin-agent-instructions";
export { PLACEMENT_INSTRUCTIONS, PLACEMENT_SYSTEM_PROMPT, NEW_TASK_LINE, EXTRACTION_INSTRUCTIONS, EXTRACTION_SYSTEM_PROMPT,
  PROMPT_LIMIT, TITLE_LIMIT, SUMMARY_LIMIT, AGENT_DESCRIPTION_LIMIT, placementMessage, extractionMessage,
  type ExistingAgent, type PlacementContext, type CatalogTask, type Catalog } from "@kairos/domain/builtin-agent-instructions";
import { oneLine } from "./model-call.js";

// ------------------------------------------------------------------ Task placement (naming)

export const PRIORITIES = ["critical", "high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];
/** Focus Queue's SUMMARY_LIMIT_REPLY for the card summary the model writes. */
export const SUMMARY_LIMIT_REPLY = 400;

/** KAI-124: the agent's contract role, as the placement model reads the objective. */
export const AGENT_ROLES = ["engineering", "orchestrator"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const PLACEMENT_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    summary: { type: "string" },
    priority: { type: "string", enum: [...PRIORITIES] },
    agent_title: { type: "string" },
    agent_description: { type: "string" },
    // KAI-124: orchestrator when the objective asks the agent to start or coordinate other agents.
    agent_role: { type: "string", enum: [...AGENT_ROLES] },
    // KAI-104: a new task's plan.md What, Why, How (empty strings for a joined task).
    plan_what: { type: "string" },
    plan_why: { type: "string" },
    plan_how: { type: "string" },
    agents: {
      type: "array",
      items: {
        type: "object",
        properties: { agent_id: { type: "string" }, agent_title: { type: "string" }, agent_description: { type: "string" } },
        required: ["agent_id", "agent_title", "agent_description"],
        additionalProperties: false,
      },
    },
  },
  required: ["title", "summary", "priority", "agent_title", "agent_description", "agent_role", "plan_what", "plan_why", "plan_how", "agents"],
  additionalProperties: false,
} as const;

export interface PlacementAnswer {
  title: string;
  summary: string | null;
  priority: Priority | null;
  agentTitle: string | null;
  agentDescription: string | null;
  /** KAI-124: the agent's contract role, or null when the model gave none. */
  role: AgentRole | null;
  /** KAI-104: a new task's plan.md What, Why, How, one sentence each; null when the model gave none. */
  plan: { what: string | null; why: string | null; how: string | null };
  /** Narrowed scopes for existing agents (KAI-104); unlisted IDs are dropped by the caller. */
  agents: { agentId: string; title: string | null; description: string | null }[];
}

/** Focus Queue's validated_reply: a missing title is an error; summary and priority are suggestions. */
export function validatedPlacement(answer: Record<string, unknown>): PlacementAnswer {
  const title = stripTitle(answer["title"], TITLE_LIMIT);
  if (title === "") throw new Error("the model returned no task title");
  const priority = (PRIORITIES as readonly unknown[]).includes(answer["priority"]) ? answer["priority"] as Priority : null;
  return {
    title,
    summary: atMostSentences(oneLine(answer["summary"], SUMMARY_LIMIT_REPLY), SUMMARY_SENTENCES) || null,
    plan: { what: firstSentence(answer["plan_what"]), why: firstSentence(answer["plan_why"]), how: firstSentence(answer["plan_how"]) },
    priority,
    agentTitle: stripTitle(answer["agent_title"], TITLE_LIMIT) || null,
    agentDescription: oneLine(answer["agent_description"], AGENT_DESCRIPTION_LIMIT) || null,
    role: (AGENT_ROLES as readonly unknown[]).includes(answer["agent_role"]) ? answer["agent_role"] as AgentRole : null,
    agents: (Array.isArray(answer["agents"]) ? answer["agents"] : []).flatMap((raw: unknown) => {
      if (typeof raw !== "object" || raw === null) return [];
      const a = raw as Record<string, unknown>;
      if (typeof a["agent_id"] !== "string") return [];
      return [{ agentId: a["agent_id"].trim().toLowerCase(), title: stripTitle(a["agent_title"], TITLE_LIMIT) || null, description: oneLine(a["agent_description"], AGENT_DESCRIPTION_LIMIT) || null }];
    }),
  };
}

/** The card summary is one to three sentences (KAI-104 confirmation of the placement prompt's rule). */
export const SUMMARY_SENTENCES = 3;
/** Sentence ends: terminal punctuation, optional closing quote or bracket, then whitespace. */
const SENTENCE_END = /(?<=[.!?][)"'”’\]]?)\s+(?=\S)/u;

/** The first `max` sentences of one line of text; text with fewer is returned unchanged. */
export function atMostSentences(text: string, max: number): string {
  const parts = text.split(SENTENCE_END);
  return parts.length <= max ? text : parts.slice(0, max).join(" ");
}

/** One plan sentence: one line, at most 300 characters, the first sentence only; null when blank. */
function firstSentence(value: unknown): string | null {
  return atMostSentences(oneLine(value, 300), 1) || null;
}

function stripTitle(value: unknown, limit: number): string {
  // Python's str.strip(" \"'`:-—") on both ends, then one line.
  return oneLine(String(value ?? "").replace(/^[\s"'`:\-—]+|[\s"'`:\-—]+$/g, ""), limit);
}

// ------------------------------------------------------------------ Data extraction

export const DESTINATIONS = ["user", "project", "task", "new_task"] as const;
export const KINDS = ["preference", "deferred", "decision", "reference"] as const;
export type Destination = (typeof DESTINATIONS)[number];
export type Kind = (typeof KINDS)[number];
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.85;
export const TEXT_LIMIT = 200;
export const MAX_CANDIDATES = 12;

// Explicit cross-project wording required before anything may be user-scoped.
const PROJECTS = String.raw`(?:projects?|repos?|repositor(?:y|ies)|codebases?)\b`;
const ALL_PROJECTS = String.raw`\b(?:all|every|each|any)\s+(?:of\s+)?(?:(?:my|our|the)\s+)?${PROJECTS}|\bacross\s+(?:my\s+)?${PROJECTS}|\b(?:no\s+matter|regardless\s+of)\s+(?:which|what|the)\s+${PROJECTS}|\b(?:whichever|whatever)\s+${PROJECTS}|\b(?:anything|everything)\s+(?:of\s+mine|i\s+(?:do|build|write|make|work\s+on))\b|\b(?:everywhere|wherever)\s+i\s+work\b`;
const USER_SCOPE_EVIDENCE = new RegExp(String.raw`${ALL_PROJECTS}|\balways\s+(use|do|write|keep|prefer|want|need|expect)\b`, "i");
const PROJECT_SCOPE_EVIDENCE = /\b(?:this|the|our)\s+(?:project|site|website|repo|app)\b/i;
const GLOBAL_SCOPE_EVIDENCE = new RegExp(ALL_PROJECTS, "i");
// "My projects", all of them: the user's own rule, even when the model names the current project.
const MY_PROJECTS_EVIDENCE = new RegExp(String.raw`\b(?:all|every|each|any)\s+(?:(?:one\s+)?of\s+)?my\s+${PROJECTS}|\bacross\s+(?:all\s+(?:of\s+)?)?my\s+${PROJECTS}`, "i");
// KAI-240: wording about one reply, message, or step, and wording that makes a rule lasting anyway.
const ONE_TIME_EVIDENCE = /\bthis\s+(?:one\s+)?(?:time|once|answer|reply|response|message|step|turn)\b|\b(?:just|only)\s+(?:this\s+)?once\b|\bfor\s+now\b(?!\s+and\b)|\b(?:your|the)\s+next\s+(?:answer|reply|response|message|step)\b/i;
const LASTING_EVIDENCE = /\b(?:always|never|every|each|whenever|all)\b|\bfrom\s+now\s+on\b|\bgoing\s+forward\b|\bfuture\b|\bin\s+general\b|\b(?:in|for|on)\s+this\s+(?:project|repo|task)\b/i;
const MATCH_STOPWORDS = new Set(["about", "after", "again", "also", "and", "any", "are", "but", "can",
  "create", "do", "for", "from", "have", "into", "later", "make", "need",
  "now", "our", "page", "please", "project", "should", "task", "the",
  "this", "that", "with", "want", "would", "you"]);

const ATOM_SCHEMA = {
  type: "object",
  properties: {
    applies_to: { type: "string", enum: ["now", "later"] },
    quote: { type: "string" },
    text: { type: "string" },
    kind: { type: "string", enum: [...KINDS] },
    destination: { type: "string", enum: [...DESTINATIONS] },
    target_id: { type: "string" },
    confidence: { type: "number" },
    title: { type: "string" },
    rationale: { type: "string" },
  },
  required: ["applies_to", "quote", "text", "kind", "destination", "target_id", "confidence", "title", "rationale"],
  additionalProperties: false,
} as const;
export const EXTRACTION_SCHEMA = {
  type: "object",
  properties: { atoms: { type: "array", items: ATOM_SCHEMA } },
  required: ["atoms"],
  additionalProperties: false,
} as const;

function matchWords(value: string): Set<string> {
  const words = value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return new Set(words.filter((w) => w.length > 2 && !MATCH_STOPWORDS.has(w)).map((w) => (w.endsWith("s") && w.length > 4 ? w.slice(0, -1) : w)));
}
const overlap = (a: Set<string>, b: Set<string>) => [...a].filter((w) => b.has(w)).length;

/** Focus Queue's candidate_catalog scoring: open tasks the prompt names or shares words with, the current task kept. */
export function shortlist(prompt: string, projects: { id: string; name: string }[], tasks: CatalogTask[], current: { projectId: string; taskId: string | null }): Catalog {
  const promptWords = matchWords(prompt.slice(0, PROMPT_LIMIT));
  const upper = prompt.toUpperCase();
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const scored: { score: number; row: CatalogTask }[] = [];
  for (const row of tasks) {
    const explicit = new RegExp(`(?<![A-Z0-9])${row.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Z0-9])`).test(upper);
    let score = 100 * Number(explicit) + 5 * overlap(promptWords, matchWords(row.title)) + overlap(promptWords, matchWords(row.summary)) + 2 * overlap(promptWords, matchWords(names.get(row.project_id) ?? ""));
    if (current.taskId !== null && row.id === current.taskId.toUpperCase()) score += 1;
    if (score > 0) scored.push({ score, row });
  }
  scored.sort((a, b) => b.score - a.score || (a.row.id < b.row.id ? -1 : 1));
  const selected = scored.slice(0, MAX_CANDIDATES).map((s) => s.row);
  if (current.taskId !== null && !selected.some((r) => r.id === current.taskId!.toUpperCase())) {
    const mine = tasks.find((r) => r.id === current.taskId!.toUpperCase());
    if (mine !== undefined) {
      if (selected.length < MAX_CANDIDATES) selected.push(mine);
      else {
        // An explicit ID in the prompt has stronger evidence than the current task.
        for (let i = selected.length - 1; i >= 0; i--) if (!upper.includes(selected[i]!.id)) { selected[i] = mine; break; }
      }
    }
  }
  return { id: current.projectId, name: names.get(current.projectId) ?? current.projectId, projects, tasks: selected };
}

export interface Atom {
  quote: string;
  text: string;
  kind: Kind;
  destination: Destination;
  target_id: string;
  confidence: number;
  title: string;
  rationale: string;
  /** Set when a task atom's project is known. */
  project_id?: string;
}

const normalized = (text: string) => text.split(/\s+/).filter(Boolean).join(" ").toLowerCase();
/** The sentences of `prompt` that `quote` touches, so a quote cannot leave out "for this answer". */
function sentencesAround(prompt: string, quote: string): string {
  const part = normalized(quote);
  const at = normalized(prompt).indexOf(part), end = at + part.length;
  let from = 0;
  return prompt.split(/(?<=[.!?])\s+|\n+/).map(normalized).filter((s) => s !== "").filter((sentence) => {
    const start = from;
    from += sentence.length + 1;
    return start < end && start + sentence.length > at;
  }).join(" ");
}
const sentenceCount = (text: string) => text.split(/(?<=[.!?])\s+/).filter((p) => p.trim() !== "").length;

/**
 * Focus Queue's validate_atom: policy guards. Returns the cleaned atom, or a reason it goes to the
 * review inbox instead (unknown or cross-project targets, scope inflation, deferral violations,
 * weak confidence). Null for an atom with no usable shape.
 */
export function validateAtom(raw: unknown, catalog: Catalog, prompt: string, threshold = DEFAULT_CONFIDENCE_THRESHOLD): { atom: Atom; inbox: string | null } | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  const quote = String(a["quote"] ?? "");
  const rawText = String(a["text"] ?? "").split(/\s+/).filter(Boolean).join(" ");
  const text = oneLine(rawText, TEXT_LIMIT);
  const kind = a["kind"];
  const destination = a["destination"];
  const target = String(a["target_id"] ?? "").trim();
  const confidence = a["confidence"];
  if (text === "" || !(KINDS as readonly unknown[]).includes(kind) || !(DESTINATIONS as readonly unknown[]).includes(destination)) return null;
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) return null;
  const atom: Atom = {
    quote, text, kind: kind as Kind, destination: destination as Destination, target_id: target,
    confidence: Math.min(Math.max(confidence, 0), 1),
    title: oneLine(a["title"], TITLE_LIMIT) || text.slice(0, 40),
    rationale: oneLine(a["rationale"], 200),
  };
  const inbox = (reason: string) => ({ atom, inbox: reason });
  if (!normalized(prompt).includes(normalized(quote))) return inbox("quote not found verbatim in the prompt");
  if (a["applies_to"] === "now") return inbox("applies only to the current request");
  if (atom.kind === "preference") {
    const said = sentencesAround(prompt, quote);
    if (ONE_TIME_EVIDENCE.test(said) && !LASTING_EVIDENCE.test(said)) return inbox("the wording is about one reply or step");
  }
  if (rawText.length > TEXT_LIMIT || sentenceCount(rawText) > 2) return inbox("memory text exceeds two sentences or 200 characters");
  const tasks = new Map(catalog.tasks.map((r) => [r.id, r.project_id]));
  const projects = new Set(catalog.projects.map((p) => p.id));
  if (atom.confidence < threshold) return inbox(`confidence ${atom.confidence.toFixed(2)} below threshold ${threshold.toFixed(2)}`);
  if (atom.destination === "project" && atom.kind === "preference" && MY_PROJECTS_EVIDENCE.test(quote) && !/\b(?:not|only|just|except|but)\b/i.test(quote)) return { atom: { ...atom, destination: "user", target_id: "user" }, inbox: null };
  if (atom.destination === "user") {
    if (atom.kind !== "preference") return inbox("only preferences may be user-scoped");
    const named = catalog.projects.filter((p) => p.name.length >= 5 && quote.toLowerCase().includes(p.name.toLowerCase())).map((p) => p.id);
    if (!USER_SCOPE_EVIDENCE.test(quote) || ((PROJECT_SCOPE_EVIDENCE.test(quote) || named.length > 0) && !GLOBAL_SCOPE_EVIDENCE.test(quote))) {
      // Without cross-project wording the smallest scope that still holds the preference is the
      // project the quote names, else the current one.
      const fallback = named.length === 1 ? named[0]! : catalog.id;
      if (named.length > 1 || !projects.has(fallback)) return inbox("no explicit cross-project scope evidence in the quote");
      return { atom: { ...atom, destination: "project", target_id: fallback }, inbox: null };
    }
    return { atom: { ...atom, target_id: "user" }, inbox: null };
  }
  if (atom.destination === "project") {
    if (atom.kind !== "preference") return inbox("only preferences may be project context");
    if (!projects.has(target)) return inbox(`unknown project ${JSON.stringify(oneLine(target, 40))}`);
    return { atom, inbox: null };
  }
  if (atom.destination === "task") {
    const project = tasks.get(target.toUpperCase());
    if (project === undefined) return inbox(`unknown or closed task ${JSON.stringify(oneLine(target, 40))}`);
    return { atom: { ...atom, target_id: target.toUpperCase(), project_id: project }, inbox: null };
  }
  if (atom.kind !== "deferred" && atom.kind !== "decision") return inbox("new tasks must be deferred work or decisions");
  if (!projects.has(target)) return inbox(`unknown project ${JSON.stringify(oneLine(target, 40))}`);
  // A first-person promise to create an external account is a deferred user action. Keep that
  // ownership in the task summary, even when the model's wording reads like an agent instruction.
  if (/\bI\s+(?:need|have|plan|intend)\s+to\s+(?:make|create|set up|open)\b[^.!?]{0,120}\baccount\b/i.test(quote) && !/\buser\b/i.test(atom.text)) {
    const action = /^(Create|Make|Set up|Open)\b/i.test(atom.text);
    const text = action ? `The user will ${atom.text[0]!.toLowerCase()}${atom.text.slice(1)}` : `${atom.text} The user will handle account setup.`;
    if (text.length > TEXT_LIMIT || sentenceCount(text) > 2) return inbox("user-owned account task exceeds the short-memory limit");
    return { atom: { ...atom, text }, inbox: null };
  }
  return { atom, inbox: null };
}
