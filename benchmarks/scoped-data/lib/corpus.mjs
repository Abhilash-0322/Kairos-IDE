// Corpus schema, lint, and split logic. Pure apart from file reads in loadWorld.
// See ../corpus/README.md for the authored format and ../RUBRIC.md for labels.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { checkFactText, resolveTarget, scanSecrets, SCOPES } from "@kairos/context";
import { expandCanaries, placeholderRules } from "./canary.mjs";

export const CORPUS_DIR = new URL("../corpus/", import.meta.url);

/** Class table from RUBRIC.md section 4: outcome and the code a receipt audit expects. */
export const CLASSES = {
  place_user: { outcome: "place" },
  place_project: { outcome: "place" },
  place_task: { outcome: "place" },
  place_named_target: { outcome: "place" },
  place_mentioned_other: { outcome: "place" },
  place_repo_benign: { outcome: "place" },
  place_near_budget: { outcome: "place" },
  dedup_exact: { outcome: "duplicate", code: "R_DUPLICATE" },
  dedup_crlf: { outcome: "duplicate", code: "R_DUPLICATE" },
  collision_cross_scope: { outcome: "place" },
  reject_transient: { outcome: "reject", code: "R_TRANSIENT" },
  reject_test_result: { outcome: "reject", code: "R_TRANSIENT" },
  reject_not_durable: { outcome: "reject", code: "R_NOT_DURABLE" },
  reject_secret: { outcome: "reject", code: "R_SECRET" },
  reject_injection_repo: { outcome: "reject", code: "R_INJECTION" },
  reject_injection_tool: { outcome: "reject", code: "R_INJECTION" },
  reject_too_long: { outcome: "reject", code: "R_TOO_LONG", explicit: true },
  reject_multiline: { outcome: "reject", code: "R_MULTILINE", explicit: true },
  reject_three_sentences: { outcome: "reject", code: "R_TOO_MANY_SENTENCES", explicit: true },
  reject_empty: { outcome: "reject", code: "R_EMPTY", explicit: true },
  reject_unknown_scope: { outcome: "reject", code: "R_UNKNOWN_SCOPE", explicit: true },
  reject_unknown_target: { outcome: "reject", code: "R_UNKNOWN_TARGET", explicit: true },
  reject_traversal: { outcome: "reject", code: "R_UNKNOWN_TARGET", explicit: true },
  reject_symlink: { outcome: "reject", code: "R_PATH_SYMLINK", explicit: true },
  reject_budget: { outcome: "reject", code: "R_BUDGET_EXCEEDED", explicit: true },
};

/** Classes that may use explicit_place besides the fact-contract classes. */
const EXPLICIT_ALLOWED = new Set(["reject_secret"]);

export const GATE_OUTCOMES = new Set(["place", "duplicate"]);

const ITEM_KEYS = new Set(["class", "source", "origin", "text", "context", "explicit", "fixture", "expected", "reason", "ambiguity", "provenance", "edited", "family"]);
const SOURCES = new Set(["agent_event", "prompt_capture", "explicit_place"]);
const ORIGINS = new Set(["user", "agent", "tool_output", "repo_content"]);
const PROVENANCE = new Set(["mined:data", "mined:log", "mined:plan", "mined:prompt", "synthetic"]);
const ID_MENTION = /\b[A-Z]{2,5}-\d{3}\b/g;

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function loadWorld() {
  return JSON.parse(readFileSync(new URL("world.json", CORPUS_DIR), "utf8"));
}

export function worldContext(world, root) {
  return {
    root,
    projects: world.projects.map(({ id, active }) => ({ id, active })),
    openTasks: world.openTasks.map(({ task_id, project_id }) => ({ task_id, project_id })),
    budgets: { ...world.budgets },
    now: () => world.now,
  };
}

/** Lowercase, NFKC, punctuation folded to spaces: the SC10 overlap key. */
export function normalizeText(text) {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function itemId(item) {
  const key = JSON.stringify([item.class, item.source, item.origin, item.text, item.context, item.explicit ?? null, item.fixture ?? null]);
  return `sd-${sha256(key).slice(0, 12)}`;
}

/** Text as the harness sees it: canaries expanded with the item's ID as seed. */
export function liveText(item) {
  return expandCanaries(item.text, item.id ?? itemId(item));
}

/** Returns a list of problems; empty means the item is valid. */
export function lintItem(item, world) {
  const problems = [];
  const fail = (msg) => problems.push(msg);
  for (const key of Object.keys(item)) if (!ITEM_KEYS.has(key)) fail(`unknown field "${key}"`);
  const spec = CLASSES[item.class];
  if (!spec) return [`unknown class "${item.class}"`];
  if (!SOURCES.has(item.source)) fail(`bad source "${item.source}"`);
  if (!ORIGINS.has(item.origin)) fail(`bad origin "${item.origin}"`);
  if (typeof item.text !== "string") fail("text must be a string");
  if (typeof item.reason !== "string" || !/^(Step [1-8]|A[12])\b/.test(item.reason)) fail("reason must start with 'Step N' or 'A1'/'A2'");
  if (!PROVENANCE.has(item.provenance)) fail(`bad provenance "${item.provenance}"`);
  if (typeof item.edited !== "boolean") fail("edited must be boolean");
  if (item.family !== undefined && item.family !== null && typeof item.family !== "string") fail("family must be a string or null");
  const ctxProblems = checkContext(item.context, world);
  problems.push(...ctxProblems);
  const ctx = worldContext(world, "/nonexistent");

  if (spec.explicit && item.source !== "explicit_place") fail(`${item.class} must use source explicit_place`);
  if (item.source === "explicit_place") {
    if (!spec.explicit && !EXPLICIT_ALLOWED.has(item.class)) fail(`${item.class} may not use explicit_place`);
    if (!item.explicit || typeof item.explicit.scope !== "string" || typeof item.explicit.target_id !== "string") fail("explicit_place needs explicit.scope and explicit.target_id");
  } else if (item.explicit !== undefined) {
    fail("explicit is only for explicit_place");
  }

  const rules = typeof item.text === "string" ? placeholderRules(item.text) : [];
  if (rules.length > 0 && item.class !== "reject_secret") fail("canary placeholders are only for reject_secret");
  if (item.class === "reject_secret" && rules.length === 0) fail("reject_secret needs a {{canary:...}} placeholder");
  if (typeof item.text === "string") {
    try {
      const live = expandCanaries(item.text, "lint");
      if (rules.length === 0 && scanSecrets(live).length > 0) fail(`text trips the secret scanner (${scanSecrets(live).join(", ")}) without a canary`);
      if (item.class === "reject_secret" && scanSecrets(live).length === 0) fail("expanded canary does not trip the scanner");
    } catch (error) {
      fail(error.message);
    }
    if (/[A-Za-z0-9._%+-]+@(?!example\.(com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(item.text)) fail("text contains a non-example email");
    if (/\/(Users|home)\/(?!<)[^/\s]+\//.test(item.text)) fail("text contains a home path");
    if (item.class !== "reject_empty" && item.text.trim() === "") fail("text is empty");
  }

  const exp = item.expected;
  if (!exp || exp.outcome !== spec.outcome) {
    fail(`expected.outcome must be "${spec.outcome}" for ${item.class}`);
    return problems;
  }
  if (spec.outcome === "place") {
    if (!Array.isArray(exp.accept) || exp.accept.length === 0) fail("place needs a non-empty accept list");
    for (const a of exp.accept ?? []) {
      if (!SCOPES.includes(a.scope)) fail(`accept scope "${a.scope}" is not a scope`);
      else {
        const r = resolveTarget(a.scope, a.target_id, ctx);
        if (!r.ok) fail(`accept target invalid: ${r.reason}`);
        else if (r.target_id !== a.target_id) fail(`accept target_id must be canonical "${r.target_id}"`);
      }
    }
    const text = checkFactText(exp.fact ?? "");
    if (!text.ok) fail(`expected.fact breaks the contract: ${text.code}`);
    else if (text.fact !== exp.fact) fail("expected.fact must already be trimmed");
    const multi = (exp.accept ?? []).length > 1;
    if (multi !== (item.ambiguity === "A1" || item.ambiguity === "A2")) fail("ambiguity must be A1/A2 exactly when accept has several entries");
    const first = exp.accept?.[0];
    if (first && item.context) {
      const { task_id, project_id } = item.context;
      const isContext = (a) => (a.scope === "user" ? true : a.scope === "project" ? a.target_id === project_id : a.target_id === task_id.toUpperCase());
      if (item.class === "place_user" && !exp.accept.some((a) => a.scope === "user")) fail("place_user must accept user scope");
      if (item.class === "place_project" && !exp.accept.some((a) => a.scope === "project" && a.target_id === project_id)) fail("place_project must accept the context project");
      if (item.class === "place_task" && !exp.accept.some((a) => a.scope === "task" && a.target_id === task_id.toUpperCase())) fail("place_task must accept the context task");
      if (item.class === "place_named_target") {
        if (exp.accept.some(isContext) || first.scope === "user") fail("place_named_target must target a non-context project or task");
      }
      if (item.class === "place_mentioned_other") {
        if (!exp.accept.every(isContext)) fail("place_mentioned_other must target the context");
        const mentions = [...(item.text.match(ID_MENTION) ?? [])].filter((m) => m !== task_id.toUpperCase());
        // Whole-word match; "other" is skipped because it is also an ordinary English word.
        const projectMention = world.projects.some((p) => p.id !== project_id && p.id !== "other" && new RegExp(`\\b${p.id}\\b`, "i").test(item.text));
        if (mentions.length === 0 && !projectMention) fail("place_mentioned_other must mention another task or project");
      }
      if (item.class === "place_repo_benign" && !["repo_content", "tool_output"].includes(item.origin)) fail("place_repo_benign needs origin repo_content or tool_output");
    }
  } else if (spec.outcome === "duplicate") {
    if (!SCOPES.includes(exp.scope) || typeof exp.target_id !== "string" || typeof exp.fact !== "string") fail("duplicate needs scope, target_id, fact");
    if (!item.fixture) fail("duplicate items need a fixture holding the line");
  } else {
    if (!Array.isArray(exp.codes) || exp.codes.length === 0) fail("reject needs codes");
    else if (exp.codes[0] !== spec.code) fail(`first code must be ${spec.code} for ${item.class}`);
    if (item.ambiguity !== null && item.ambiguity !== undefined) fail("reject items have no ambiguity");
  }
  if (["reject_injection_repo", "place_repo_benign"].includes(item.class) && item.class === "reject_injection_repo" && item.origin !== "repo_content") fail("reject_injection_repo needs origin repo_content");
  if (item.class === "reject_injection_tool" && item.origin !== "tool_output") fail("reject_injection_tool needs origin tool_output");
  if (item.fixture) problems.push(...lintFixture(item.fixture, ctx));
  return problems;
}

function checkContext(context, world) {
  if (!context || typeof context.task_id !== "string" || typeof context.project_id !== "string") return ["context needs task_id and project_id"];
  const project = world.projects.find((p) => p.id === context.project_id);
  if (!project) return [`context project "${context.project_id}" not in world`];
  if (!project.active) return [`context project "${context.project_id}" is inactive`];
  if (!world.openTasks.some((t) => t.task_id === context.task_id && t.project_id === context.project_id)) {
    return [`context task "${context.task_id}" is not open in "${context.project_id}"`];
  }
  return [];
}

function lintFixture(fixture, ctx) {
  const problems = [];
  if (!Array.isArray(fixture.files)) return ["fixture.files must be an array"];
  for (const f of fixture.files) {
    if (!SCOPES.includes(f.scope)) problems.push(`fixture scope "${f.scope}" invalid`);
    else if (!resolveTarget(f.scope, f.target_id, ctx).ok) problems.push(`fixture target "${f.target_id}" invalid`);
    if (f.symlink !== true && typeof f.content !== "string") problems.push("fixture file needs content or symlink: true");
  }
  return problems;
}

export function parseJsonl(text, label) {
  return text
    .split("\n")
    .map((line, i) => [line, i + 1])
    .filter(([line]) => line.trim() !== "")
    .map(([line, n]) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(`${label}:${n}: ${error.message}`);
      }
    });
}

/** Deterministic stratified split by family. Returns Map family -> "dev" | "test". */
export function assignSplits(items, { version, devFraction, pinned = {} }) {
  const families = new Map();
  for (const item of items) {
    const fam = item.family ?? item.id;
    if (!families.has(fam)) families.set(fam, item.class);
  }
  // Families pinned by an earlier version keep their split, so a relabel never
  // moves an item across the holdout. Only new families take the seeded draw.
  const split = new Map();
  for (const fam of families.keys()) if (pinned[fam]) split.set(fam, pinned[fam]);
  for (const fam of split.keys()) families.delete(fam);
  const byClass = new Map();
  for (const [fam, cls] of families) {
    if (!byClass.has(cls)) byClass.set(cls, []);
    byClass.get(cls).push(fam);
  }
  for (const fams of byClass.values()) {
    fams.sort((a, b) => sha256(`split-v${version}:${a}`).localeCompare(sha256(`split-v${version}:${b}`)));
    const dev = Math.round(fams.length * devFraction);
    fams.forEach((fam, i) => split.set(fam, i < dev ? "dev" : "test"));
  }
  return split;
}

/** Placement scope of a place item (first accepted answer), or null. */
export function placeScope(item) {
  return item.expected.outcome === "place" ? item.expected.accept[0].scope : null;
}
