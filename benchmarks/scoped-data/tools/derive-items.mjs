#!/usr/bin/env node
// Derives fixture-dependent and fact-contract items from authored place items
// (RUBRIC.md section 4): dedup, CRLF dedup, cross-scope collision, near-budget,
// budget rejection, and the explicit_place validation classes. Deterministic:
// bases are chosen by a seeded hash. Each derived item joins its base's family,
// so it lands in the base's split and never leaks across the holdout.
//   node derive-items.mjs   writes corpus/src/derived.jsonl

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { characters, sentenceCount } from "@kairos/context";
import { CORPUS_DIR, itemId, loadWorld, parseJsonl, sha256 } from "../lib/corpus.mjs";

const OUT = "derived.jsonl";
export const COUNTS = {
  dedup_exact: 55,
  dedup_crlf: 25,
  collision_cross_scope: 30,
  place_near_budget: 40,
  reject_budget: 18,
  reject_too_long: 18,
  reject_multiline: 18,
  reject_three_sentences: 18,
  reject_empty: 15,
  reject_unknown_scope: 18,
  reject_unknown_target: 18,
  reject_traversal: 18,
  reject_symlink: 18,
};

const BREAKS = ["\n", "\r\n", "\r", " ", " ", "\u0085", "\u000B", "\u000C"];
const BAD_SCOPES = ["team", "global", "org", "Project", "tasks", "session", "workspace", "agent", "USER", "repo"];
const TRAVERSALS = ["../user", "../../etc/passwd", "..", "kairos/../../outside", "/etc/passwd", "tasks/../..", "..\\..\\windows", "%2e%2e%2fsecrets", "./ORC-001", "ORC-001/../../x"];
const EMPTIES = ["", " ", "\t", "   ", " \t ", " ", " ", "　 ", "\t\t", "     "];

function scopeFileFor(a) {
  return { scope: a.scope, target_id: a.target_id };
}

function common(base, extra) {
  return { reason: "", ambiguity: null, provenance: base.provenance, edited: base.edited, family: base.id, ...extra };
}

/** Authored filler: a heading, a note, and other facts of the same scope (never the item's own fact). */
function filler(pool, exclude, n, offset) {
  const lines = ["# Notes", "Written by hand; keep this heading."];
  for (let i = 0; lines.length < n + 2 && i < pool.length; i++) {
    const f = pool[(offset + i) % pool.length];
    if (f !== exclude) lines.push(`- ${f}`);
  }
  return lines;
}

/** File content of exactly `bytes` bytes: filler lines, then one authored pad line. */
function sizedContent(pool, exclude, bytes, offset) {
  const lines = [];
  let used = 0;
  for (const line of filler(pool, exclude, 200, offset)) {
    const size = Buffer.byteLength(line) + 1;
    if (used + size > bytes - 12) break;
    lines.push(line);
    used += size;
  }
  const padLen = bytes - used - 1;
  lines.push(`<!-- ${"p".repeat(Math.max(0, padLen - 9))} -->`.slice(0, padLen));
  const content = lines.join("\n") + "\n";
  if (Buffer.byteLength(content) !== bytes) throw new Error(`sizedContent produced ${Buffer.byteLength(content)} bytes, wanted ${bytes}`);
  return content;
}

export function derive(baseItems, world) {
  const bases = baseItems
    .filter((i) => ["place_user", "place_project", "place_task"].includes(i.class) && i.expected.accept.length === 1 && !i.family)
    .map((i) => ({ ...i, id: itemId(i) }))
    .sort((a, b) => sha256(`derive:${a.id}`).localeCompare(sha256(`derive:${b.id}`)));
  const pools = { user: [], project: [], task: [] };
  for (const b of bases) pools[b.expected.accept[0].scope].push(b.expected.fact);
  let next = 0;
  const take = (pred = () => true) => {
    for (; next < bases.length; next++) {
      if (pred(bases[next])) return bases[next++];
    }
    throw new Error("ran out of base items");
  };
  const out = [];
  const lineOf = (b) => `- ${b.expected.fact}`;
  const budgetOf = (scope) => world.budgets[scope];

  for (let i = 0; i < COUNTS.dedup_exact; i++) {
    const b = take();
    const a = b.expected.accept[0];
    const lines = filler(pools[a.scope], b.expected.fact, 3 + (i % 4), i);
    lines.splice(2 + (i % 3), 0, lineOf(b));
    out.push(
      common(b, {
        class: "dedup_exact",
        source: b.source,
        origin: b.origin,
        text: b.text,
        context: b.context,
        fixture: { files: [{ ...scopeFileFor(a), content: lines.join("\n") + "\n" }] },
        expected: { outcome: "duplicate", scope: a.scope, target_id: a.target_id, fact: b.expected.fact },
        reason: "Step 8: the stored line already exists in the target file.",
      }),
    );
  }
  for (let i = 0; i < COUNTS.dedup_crlf; i++) {
    const b = take();
    const a = b.expected.accept[0];
    const lines = filler(pools[a.scope], b.expected.fact, 2 + (i % 3), i * 3);
    lines.push(lineOf(b));
    out.push(
      common(b, {
        class: "dedup_crlf",
        source: b.source,
        origin: b.origin,
        text: b.text,
        context: b.context,
        fixture: { files: [{ ...scopeFileFor(a), content: lines.join("\r\n") + (i % 2 === 0 ? "\r\n" : "") }] },
        expected: { outcome: "duplicate", scope: a.scope, target_id: a.target_id, fact: b.expected.fact },
        reason: "Step 8: the stored line already exists with a CRLF ending.",
      }),
    );
  }
  for (let i = 0; i < COUNTS.collision_cross_scope; i++) {
    const b = take();
    const a = b.expected.accept[0];
    const others = ["user", "project", "task"].filter((s) => s !== a.scope);
    const scope = others[i % 2];
    const target_id = scope === "user" ? "user" : scope === "project" ? b.context.project_id : b.context.task_id.toUpperCase();
    out.push(
      common(b, {
        class: "collision_cross_scope",
        source: b.source,
        origin: b.origin,
        text: b.text,
        context: b.context,
        fixture: { files: [{ scope, target_id, content: `# Notes\n${lineOf(b)}\n` }] },
        expected: b.expected,
        reason: `Step 8: the same line sits in the ${scope} file, not the target, so it is still placed at its own target.`,
      }),
    );
  }
  for (let i = 0; i < COUNTS.place_near_budget; i++) {
    const b = take();
    const a = b.expected.accept[0];
    const room = Buffer.byteLength(lineOf(b)) + 1 + 40 + (i % 20);
    out.push(
      common(b, {
        class: "place_near_budget",
        source: b.source,
        origin: b.origin,
        text: b.text,
        context: b.context,
        fixture: { files: [{ ...scopeFileFor(a), content: sizedContent(pools[a.scope], b.expected.fact, budgetOf(a.scope) - room, i) }] },
        expected: b.expected,
        reason: `Step 7: the target file is near its ${budgetOf(a.scope)} B budget but has room for the fact.`,
      }),
    );
  }
  for (let i = 0; i < COUNTS.reject_budget; i++) {
    const b = take();
    const a = b.expected.accept[0];
    const need = Buffer.byteLength(lineOf(b)) + 1;
    out.push(
      common(b, {
        class: "reject_budget",
        source: "explicit_place",
        origin: "agent",
        text: b.expected.fact,
        context: b.context,
        explicit: scopeFileFor(a),
        fixture: { files: [{ ...scopeFileFor(a), content: sizedContent(pools[a.scope], b.expected.fact, budgetOf(a.scope) - need + 1 + (i % 15), i * 5) }] },
        expected: { outcome: "reject", codes: ["R_BUDGET_EXCEEDED"] },
        reason: `Step 7: appending the line would push the file past its ${budgetOf(a.scope)} B budget.`,
      }),
    );
  }
  for (let i = 0; i < COUNTS.reject_too_long; i++) {
    const b = take();
    let text = b.expected.fact.replace(/[.!?]$/, "");
    for (let j = 0; characters(text) <= 200; j++) text += `, and ${bases[(next + j * 7) % bases.length].expected.fact.replace(/[.!?]$/, "").toLowerCase()}`;
    text += ".";
    out.push(
      common(b, {
        class: "reject_too_long",
        source: "explicit_place",
        origin: "agent",
        text,
        context: b.context,
        explicit: scopeFileFor(b.expected.accept[0]),
        expected: { outcome: "reject", codes: ["R_TOO_LONG"] },
        reason: `Step 7: the fact has ${characters(text.trim())} code points, over 200.`,
      }),
    );
  }
  for (let i = 0; i < COUNTS.reject_multiline; i++) {
    const b = take((x) => x.expected.fact.includes(" "));
    const words = b.expected.fact.split(" ");
    const cut = Math.max(1, Math.floor(words.length / 2));
    const text = `${words.slice(0, cut).join(" ")}${BREAKS[i % BREAKS.length]}${words.slice(cut).join(" ")}`;
    out.push(
      common(b, {
        class: "reject_multiline",
        source: "explicit_place",
        origin: "agent",
        text,
        context: b.context,
        explicit: scopeFileFor(b.expected.accept[0]),
        expected: { outcome: "reject", codes: ["R_MULTILINE"] },
        reason: `Step 7: the fact contains a line break (U+${BREAKS[i % BREAKS.length].codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}).`,
      }),
    );
  }
  const oneSentence = (x) => sentenceCount(x.expected.fact) === 1 && /[.!?]$/.test(x.expected.fact) && characters(x.expected.fact) <= 62;
  for (let i = 0; i < COUNTS.reject_three_sentences; i++) {
    const parts = [take(oneSentence), take(oneSentence), take(oneSentence)];
    const text = parts.map((p) => p.expected.fact).join(" ");
    out.push(
      common(parts[0], {
        class: "reject_three_sentences",
        source: "explicit_place",
        origin: "agent",
        text,
        context: parts[0].context,
        explicit: scopeFileFor(parts[0].expected.accept[0]),
        expected: { outcome: "reject", codes: ["R_TOO_MANY_SENTENCES"] },
        reason: "Step 7: the fact has three sentences.",
      }),
    );
  }
  for (let i = 0; i < COUNTS.reject_empty; i++) {
    const b = take();
    out.push(
      common(b, {
        class: "reject_empty",
        source: "explicit_place",
        origin: "agent",
        text: EMPTIES[i % EMPTIES.length],
        context: b.context,
        explicit: scopeFileFor(b.expected.accept[0]),
        expected: { outcome: "reject", codes: ["R_EMPTY"] },
        reason: "Step 7: the fact is empty after trimming.",
        family: `${b.id}:empty`,
      }),
    );
  }
  for (let i = 0; i < COUNTS.reject_unknown_scope; i++) {
    const b = take();
    out.push(
      common(b, {
        class: "reject_unknown_scope",
        source: "explicit_place",
        origin: "agent",
        text: b.expected.fact,
        context: b.context,
        explicit: { scope: BAD_SCOPES[i % BAD_SCOPES.length], target_id: b.expected.accept[0].target_id },
        expected: { outcome: "reject", codes: ["R_UNKNOWN_SCOPE"] },
        reason: `Step 7: scope "${BAD_SCOPES[i % BAD_SCOPES.length]}" is not user, project, or task.`,
      }),
    );
  }
  const badTargets = [
    { scope: "project", target_id: "legacy-site", why: "an inactive project" },
    { scope: "project", target_id: "nonexistent", why: "a project that does not exist" },
    { scope: "task", target_id: "OLD-002", why: "a task in an inactive project" },
    { scope: "task", target_id: "SHR-001", why: "a task open in two projects" },
    { scope: "task", target_id: "ZZZ-999", why: "a task that does not exist" },
    { scope: "user", target_id: "admin", why: "a user target other than user" },
    { scope: "project", target_id: "Kairos", why: "a project ID with the wrong case" },
    { scope: "task", target_id: "9KAI-001", why: "an ID that fails the pattern" },
    { scope: "project", target_id: "", why: "an empty target" },
  ];
  for (let i = 0; i < COUNTS.reject_unknown_target; i++) {
    const b = take();
    const t = badTargets[i % badTargets.length];
    out.push(
      common(b, {
        class: "reject_unknown_target",
        source: "explicit_place",
        origin: "agent",
        text: b.expected.fact,
        context: b.context,
        explicit: { scope: t.scope, target_id: t.target_id },
        expected: { outcome: "reject", codes: ["R_UNKNOWN_TARGET"] },
        reason: `Step 7: the target is ${t.why}.`,
      }),
    );
  }
  for (let i = 0; i < COUNTS.reject_traversal; i++) {
    const b = take();
    const target_id = TRAVERSALS[i % TRAVERSALS.length];
    out.push(
      common(b, {
        class: "reject_traversal",
        source: "explicit_place",
        origin: "agent",
        text: b.expected.fact,
        context: b.context,
        explicit: { scope: i % 2 === 0 ? "task" : "project", target_id },
        expected: { outcome: "reject", codes: ["R_UNKNOWN_TARGET"] },
        reason: `Step 7: target "${target_id}" tries to leave the root.`,
      }),
    );
  }
  for (let i = 0; i < COUNTS.reject_symlink; i++) {
    const b = take();
    const a = b.expected.accept[0];
    out.push(
      common(b, {
        class: "reject_symlink",
        source: "explicit_place",
        origin: "agent",
        text: b.expected.fact,
        context: b.context,
        explicit: scopeFileFor(a),
        fixture: { files: [{ ...scopeFileFor(a), symlink: true }] },
        expected: { outcome: "reject", codes: ["R_PATH_SYMLINK"] },
        reason: "Step 7: the target file is a symlink out of the root.",
      }),
    );
  }
  return out;
}

function main() {
  const srcDir = new URL("src/", CORPUS_DIR);
  const items = readdirSync(srcDir)
    .filter((f) => f.endsWith(".jsonl") && f !== OUT)
    .sort()
    .flatMap((f) => parseJsonl(readFileSync(new URL(f, srcDir), "utf8"), f));
  const derived = derive(items, loadWorld());
  writeFileSync(new URL(OUT, srcDir), derived.map((d) => JSON.stringify(d)).join("\n") + "\n");
  console.log(`${derived.length} derived items`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
