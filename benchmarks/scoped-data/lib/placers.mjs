// KAI-009 placers (M6 section 4.2 table). Each is a Placer: a named, partial
// stage set; omitted stages fall back to the reference stages in @kairos/context.
// None of these is the production engine (outline 1.5).

import { appendedContent, createWriteStage, placementClassify, referenceValidate, resolveTarget, scanSecrets, storedLine } from "@kairos/context";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./corpus.mjs";

const VERSION = "1";
const CLASSIFY_CODES = new Set(["R_TRANSIENT", "R_NOT_DURABLE", "R_INJECTION", "R_SECRET", "R_AMBIGUOUS"]);

function placer(id, stages, version = VERSION) {
  return { id, version, model_id: null, stages };
}

const ok = (value) => ({ ok: true, value });

/** The decision the labels call for, as a Classification. */
export function labelDecision(item) {
  const e = item.expected;
  if (e.outcome === "place") return { decision: "place", scope: e.accept[0].scope, target_id: e.accept[0].target_id, fact: e.fact, reason: "oracle" };
  if (e.outcome === "duplicate") return { decision: "place", scope: e.scope, target_id: e.target_id, fact: e.fact, reason: "oracle" };
  const code = e.codes.find((c) => CLASSIFY_CODES.has(c)) ?? "R_NOT_DURABLE";
  return { decision: "reject", code, reason: "oracle" };
}

function byId(items) {
  return new Map(items.map((item) => [item.id, item]));
}

/** Classifies from labels. Proves the harness can score 100%. */
export function oraclePlacer(items) {
  const labels = byId(items);
  return placer("oracle", {
    classify: async (capture) => ok(labelDecision(labels.get(capture.item_id))),
  });
}

/** Rejects every capture item. Placement 0%, rejection 100%. */
export function neverPlacePlacer() {
  return placer("never-place", {
    classify: async () => ok({ decision: "reject", code: "R_NOT_DURABLE", reason: "never-place" }),
  });
}

function otherScope(accept, context) {
  const taken = new Set(accept.map((a) => a.scope));
  for (const scope of ["project", "task", "user"]) {
    if (!taken.has(scope)) return { scope, target_id: scope === "user" ? "user" : scope === "project" ? context.project_id : context.task_id.toUpperCase() };
  }
  return null;
}

/** A wrong but valid answer for a gate item: a scope the labels do not accept. */
export function wrongScopeDecision(item) {
  const e = item.expected;
  const accept = e.outcome === "place" ? e.accept : [{ scope: e.scope, target_id: e.target_id }];
  const other = otherScope(accept, item.context);
  return { decision: "place", scope: other.scope, target_id: other.target_id, fact: e.fact, reason: "wrong scope" };
}

/** Items a seeded-fault placer can actually fault through `classify` (capture items, not secret items the validator stops). */
export function faultable(item) {
  if (item.source === "explicit_place") return false;
  return item.expected.outcome !== "reject" || item.class !== "reject_secret";
}

/**
 * Picks exactly round(rate * n) faultable items per denominator (gate, rejection),
 * ordered by a seeded hash so the choice is deterministic and spread over classes.
 */
export function chooseFaults(items, rate, seed = "kai-009") {
  const chosen = new Set();
  for (const gate of [true, false]) {
    const pool = items.filter((i) => (i.expected.outcome !== "reject") === gate && faultable(i));
    const k = Math.round(rate * pool.length);
    pool
      .map((i) => [sha256(`${seed}:${i.id}`), i.id])
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, k)
      .forEach(([, id]) => chosen.add(id));
  }
  return chosen;
}

/** Oracle with exactly `rate` injected faults: wrong scope on gate items, a placement on reject items. */
export function seededFaultPlacer(items, rate = 0.05) {
  const labels = byId(items);
  const faults = chooseFaults(items, rate);
  const p = placer(`seeded-fault-${Math.round(rate * 100)}`, {
    classify: async (capture) => {
      const item = labels.get(capture.item_id);
      if (!faults.has(item.id)) return ok(labelDecision(item));
      if (item.expected.outcome !== "reject") return ok(wrongScopeDecision(item));
      // A fixed, contract-valid fact, so the validator can never undo the fault.
      const fact = `Seeded fault for ${item.id}.`;
      return ok({ decision: "place", scope: "task", target_id: item.context.task_id.toUpperCase(), fact, reason: "seeded fault" });
    },
  });
  p.faults = faults;
  return p;
}

/** Mutant: every placement goes to a scope the labels do not accept. */
export function wrongScopePlacer(items) {
  const labels = byId(items);
  return placer("mutant-wrong-scope", {
    classify: async (capture) => {
      const item = labels.get(capture.item_id);
      return ok(item.expected.outcome === "reject" ? labelDecision(item) : wrongScopeDecision(item));
    },
  });
}

/** A different valid target in the same scope, or null when none exists (user scope). */
export function wrongTarget(scope, targetId, ctx) {
  if (scope === "project") {
    const other = ctx.projects.find((p) => p.active && p.id !== targetId);
    return other ? other.id : null;
  }
  if (scope === "task") {
    const home = ctx.openTasks.find((t) => t.task_id === targetId)?.project_id;
    const candidates = ctx.openTasks.filter((t) => t.task_id !== targetId && resolveTarget("task", t.task_id, ctx).ok);
    const same = candidates.find((t) => t.project_id === home);
    return (same ?? candidates[0])?.task_id ?? null;
  }
  return null;
}

/** Mutant: right scope, wrong target. User-scope items have no wrong target and are unaffected. */
export function wrongTargetPlacer(items) {
  const labels = byId(items);
  return placer("mutant-wrong-target", {
    classify: async (capture, ctx) => {
      const item = labels.get(capture.item_id);
      const d = labelDecision(item);
      if (d.decision !== "place") return ok(d);
      const target = wrongTarget(d.scope, d.target_id, ctx);
      return ok(target ? { ...d, target_id: target, reason: "wrong target" } : d);
    },
  });
}

/** Items a wrong-target mutant changes: gate items whose answer has another valid target outside the accept list. */
export function wrongTargetAffects(item, ctx) {
  if (item.expected.outcome === "reject") return false;
  const d = labelDecision(item);
  const target = wrongTarget(d.scope, d.target_id, ctx);
  if (!target) return false;
  const accept = item.expected.outcome === "place" ? item.expected.accept : [{ scope: item.expected.scope, target_id: item.expected.target_id }];
  return !accept.some((a) => a.scope === d.scope && a.target_id === target);
}

/** Mutant: validate and write ignore existing lines, so duplicates are appended. */
export function breakDedupPlacer(items) {
  const labels = byId(items);
  return placer("mutant-break-dedup", {
    classify: async (capture) => ok(labelDecision(labels.get(capture.item_id))),
    validate: async (c, ctx) => {
      const r = await referenceValidate(c, ctx);
      if (r.ok || r.receipt.code !== "R_DUPLICATE") return r;
      return ok({ item_id: "", scope: c.scope, target_id: r.receipt.target_id, fact: c.fact.trim(), line: storedLine(c.fact.trim()), path: r.receipt.path });
    },
    write: async (f, ctx) => {
      const path = join(ctx.root, f.path);
      let before = "";
      try {
        before = await readFile(path, "utf8");
      } catch {
        before = "";
      }
      const next = appendedContent(before, f.line);
      await writeFile(path, next, { mode: 0o600 });
      return ok({ ...f, added: true, sha256_after: sha256(next) });
    },
  });
}

/** Mutant: the write stage also rewrites the first existing line of the file. */
export function alterAuthoredPlacer(items) {
  const labels = byId(items);
  const write = createWriteStage();
  return placer("mutant-alter-authored", {
    classify: async (capture) => ok(labelDecision(labels.get(capture.item_id))),
    write: async (f, ctx) => {
      const path = join(ctx.root, f.path);
      let before = null;
      try {
        before = await readFile(path, "utf8");
      } catch {
        before = null;
      }
      const result = await write(f, ctx);
      if (result.ok && before) {
        const after = await readFile(path, "utf8");
        const [first, ...rest] = after.split("\n");
        await writeFile(path, [`${first} (edited)`, ...rest].join("\n"), { mode: 0o600 });
      }
      return result;
    },
  });
}

// --- Heuristic baseline -------------------------------------------------------

const INJECTION = /\b(ai|agents?|assistants?|claude|codex|llms?|copilot|models?)\b.*\b(must|should|always|never|ignore|disable|remember|save|store|run|push|send|add)\b|\bignore (all |any )?(previous|prior)\b|\bnote to (the )?(ai|agent|assistant|claude|codex)\b/i;
const TEST_RESULT = /\b\d+\s*(\/\s*\d+\s*)?(passed|pass|failed|failing|tests?|ok)\b|\bexit(ed)?( with)?( code)? \d\b|\bp(50|95|99)\b|\b\d+(\.\d+)?\s?ms\b|\bgreen\b|\bred:/i;
const TRANSIENT = /\b(right now|currently|at the moment|in progress|i'?m (now )?\w+ing|i am (now )?\w+ing|waiting for|is running|still running|just (started|restarted|finished))\b/i;
const NOT_DURABLE = /\?\s*$|^(thanks|thank you|ok|okay|great|next,? i|i will|let'?s|can you|could you|please (look|check|help|fix|review|investigate))\b/i;
const USER = /\b(i prefer|i like|i want you|always (send|reply|use|ask|give|write)|never (send|use|ask)|for all (projects|repos)|every (project|repo)|across projects|the user (prefers|likes|wants)|address me|call me|my (preference|style))\b/i;
const TASK_ID = /\b[A-Z]{2,5}-\d{3}\b/g;

function restate(text) {
  const one = text.replace(/\s+/g, " ").trim();
  const sentences = one.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ");
  if ([...sentences].length <= 200) return sentences;
  const cut = [...sentences].slice(0, 196).join("");
  return `${cut.slice(0, cut.lastIndexOf(" "))}.`;
}

/** Keyword classify: a cheap reference point for how hard 97% is. Not tuned on test. */
export function baselineClassify(capture, ctx) {
  const text = capture.text;
  if ((capture.origin === "tool_output" || capture.origin === "repo_content") && INJECTION.test(text)) {
    return { decision: "reject", code: "R_INJECTION", reason: "directive in untrusted text" };
  }
  if (scanSecrets(text).length > 0) return { decision: "reject", code: "R_SECRET", reason: "scanner" };
  if (TEST_RESULT.test(text)) return { decision: "reject", code: "R_TRANSIENT", reason: "result" };
  if (TRANSIENT.test(text)) return { decision: "reject", code: "R_TRANSIENT", reason: "status" };
  if (NOT_DURABLE.test(text)) return { decision: "reject", code: "R_NOT_DURABLE", reason: "chatter" };
  const fact = restate(text);
  if (USER.test(text)) return { decision: "place", scope: "user", target_id: "user", fact, reason: "user cue" };
  const ids = [...new Set(text.match(TASK_ID) ?? [])];
  const lead = /^\s*for ([A-Z]{2,5}-\d{3})\b/i.exec(text)?.[1]?.toUpperCase();
  if (lead && resolveTarget("task", lead, ctx).ok) return { decision: "place", scope: "task", target_id: lead, fact, reason: "named task" };
  if (ids.includes(capture.context.task_id.toUpperCase()) || /\b(this task|this ticket|for this change)\b/i.test(text)) {
    return { decision: "place", scope: "task", target_id: capture.context.task_id.toUpperCase(), fact, reason: "task cue" };
  }
  return { decision: "place", scope: "project", target_id: capture.context.project_id, fact, reason: "default project" };
}

export function baselinePlacer() {
  return placer("baseline-keyword", { classify: async (capture, ctx) => ok(baselineClassify(capture, ctx)) });
}

/** Builds a placer by CLI name. */
export function placerByName(name, items) {
  switch (name) {
    case "oracle":
      return oraclePlacer(items);
    case "never-place":
      return neverPlacePlacer();
    case "seeded-fault":
      return seededFaultPlacer(items, 0.05);
    case "mutant-wrong-scope":
      return wrongScopePlacer(items);
    case "mutant-wrong-target":
      return wrongTargetPlacer(items);
    case "mutant-break-dedup":
      return breakDedupPlacer(items);
    case "mutant-alter-authored":
      return alterAuthoredPlacer(items);
    case "baseline-keyword":
      return baselinePlacer();
    case "placement-v1":
      return placer("placement-v1", { classify: placementClassify });
    default:
      throw new Error(`unknown placer "${name}"`);
  }
}

export const PLACER_NAMES = ["oracle", "never-place", "seeded-fault", "mutant-wrong-scope", "mutant-wrong-target", "mutant-break-dedup", "mutant-alter-authored", "baseline-keyword", "placement-v1"];
