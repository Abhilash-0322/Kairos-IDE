#!/usr/bin/env node
// KAI-009 SC4: Cohen's kappa between the agent's labels and a blind human sample,
// plus the disagreement list for adjudication.
//   node kappa.mjs --answers <kai-009-blind-labels.json> [--sample corpus/blind-sample-v1.json] [--test-file <test.jsonl>] [--out <disagreements.md>]
// A sample from an older corpus version needs that version's test split, e.g.
//   git show 2ab77c5:benchmarks/scoped-data/corpus/test.jsonl > /tmp/test-v1.jsonl
// Categories: place:user, place:project, place:task, reject. A human answer that
// is in an item's accept list counts as the agent's category (rubric section 3).

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CORPUS_DIR, parseJsonl, sha256 } from "../lib/corpus.mjs";
import { loadManifest, loadSplit } from "../run.mjs";

export const KAPPA_TARGET = 0.8;

export function parseAnswer(a) {
  if (!a?.a) return null;
  const [kind, x, y] = a.a.split(":");
  if (kind === "reject") return { decision: "reject", code: x };
  const target = x === "task" && y === "@other" ? (a.other ?? "").toUpperCase() : y;
  return { decision: "place", scope: x, target_id: target };
}

function agentCategory(item) {
  return item.expected.outcome === "reject" ? "reject" : `place:${item.expected.accept[0].scope}`;
}

/** Human category, credited to the agent's when it matches any accepted answer. */
export function humanCategory(item, answer) {
  const h = parseAnswer(answer);
  if (!h) return null;
  if (h.decision === "reject") return "reject";
  const accepted = item.expected.outcome === "place" && item.expected.accept.some((acc) => acc.scope === h.scope && acc.target_id === h.target_id);
  return accepted ? agentCategory(item) : `place:${h.scope}`;
}

/** Cohen's kappa over paired category labels. */
export function cohensKappa(pairs) {
  const n = pairs.length;
  if (n === 0) return null;
  const cats = [...new Set(pairs.flat())];
  const po = pairs.filter(([a, b]) => a === b).length / n;
  const pe = cats.reduce((s, c) => s + (pairs.filter(([a]) => a === c).length / n) * (pairs.filter(([, b]) => b === c).length / n), 0);
  return pe === 1 ? 1 : (po - pe) / (1 - pe);
}

export function compare(items, answers) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const pairs = [];
  const disagreements = [];
  let targetAgree = 0;
  let placedBoth = 0;
  let unanswered = 0;
  for (const a of answers) {
    const item = byId.get(a.id);
    if (!item) throw new Error(`answer for unknown item ${a.id}`);
    const human = humanCategory(item, a);
    if (!human) {
      unanswered++;
      continue;
    }
    const agent = agentCategory(item);
    pairs.push([agent, human]);
    const h = parseAnswer(a);
    if (agent.startsWith("place") && h.decision === "place") {
      placedBoth++;
      if (item.expected.accept.some((acc) => acc.scope === h.scope && acc.target_id === h.target_id)) targetAgree++;
    }
    const exactAgree = agent === human && (h.decision === "reject" || item.expected.accept.some((acc) => acc.scope === h.scope && acc.target_id === h.target_id));
    if (!exactAgree) disagreements.push({ item, answer: a, agent, human });
  }
  return { kappa: cohensKappa(pairs), n: pairs.length, unanswered, observed: pairs.filter(([x, y]) => x === y).length / (pairs.length || 1), targetAgree, placedBoth, disagreements };
}

/**
 * Kappa per answer provenance (`by`: human, kimi-confirmed, kimi-changed,
 * kimi-unreviewed). Model labels a human only confirmed are anchored on the
 * model, so SC4 evidence reports each group, never only the pooled number.
 */
export function compareByProvenance(items, answers) {
  const groups = Object.groupBy(answers, (a) => a.by ?? "human");
  return Object.fromEntries(
    Object.entries(groups).map(([by, list]) => {
      const r = compare(items, list);
      return [by, { kappa: r.kappa, n: r.n, observed: r.observed, disagreements: r.disagreements.length }];
    }),
  );
}

function renderDisagreements(r) {
  const lines = [
    "# KAI-009 blind-sample disagreements",
    "",
    `Cohen's kappa ${r.kappa?.toFixed(3)} over ${r.n} answered items (target ${KAPPA_TARGET}); ${r.unanswered} unanswered.`,
    `Raw category agreement ${(100 * r.observed).toFixed(1)}%. Target agreement where both placed: ${r.targetAgree}/${r.placedBoth}.`,
    "",
    "Adjudicate each row: keep the agent label, take the human label, or relabel. Adjudicated changes ship as corpus version 2.",
    "",
    "| Item | Class (agent) | Agent answer | Human answer | Text |",
    "|---|---|---|---|---|",
  ];
  for (const d of r.disagreements) {
    const e = d.item.expected;
    const agent = e.outcome === "reject" ? `reject ${e.codes.join("/")}` : e.accept.map((a) => `${a.scope}:${a.target_id}`).join(" or ");
    const human = `${d.answer.a}${d.answer.other ? ` (${d.answer.other})` : ""}${d.answer.note ? ` — ${d.answer.note}` : ""}`;
    lines.push(`| ${d.item.id} | ${d.item.class} | ${agent} | ${human.replace(/\|/g, "\\|")} | ${d.item.text.slice(0, 140).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
  }
  return lines.join("\n") + "\n";
}

function main() {
  const args = process.argv.slice(2);
  const file = args[args.indexOf("--answers") + 1];
  if (!args.includes("--answers")) throw new Error("--answers <file> is required");
  const input = JSON.parse(readFileSync(file, "utf8"));
  const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  const sample = JSON.parse(readFileSync(opt("--sample") ?? new URL("blind-sample-v1.json", CORPUS_DIR), "utf8"));
  const manifest = loadManifest();
  let items;
  if (opt("--test-file")) {
    const text = readFileSync(opt("--test-file"), "utf8");
    if (`sha256:${sha256(text)}` !== sample.testDigest) throw new Error(`--test-file digest does not match the sample's testDigest ${sample.testDigest}`);
    items = parseJsonl(text, opt("--test-file"));
  } else if (sample.corpusVersion !== manifest.version) {
    throw new Error(`sample is from corpus v${sample.corpusVersion} but the tree is v${manifest.version}; pass --test-file with that version's test split (commit ${sample.corpusCommit ?? "?"})`);
  } else {
    items = loadSplit("test", manifest);
  }
  const ids = new Set(sample.ids);
  const sampled = items.filter((i) => ids.has(i.id));
  const r = compare(sampled, input.answers);
  const byProvenance = compareByProvenance(sampled, input.answers);
  console.log(JSON.stringify({ kappa: r.kappa, n: r.n, unanswered: r.unanswered, observed: r.observed, disagreements: r.disagreements.length, pass: r.kappa !== null && r.kappa >= KAPPA_TARGET, byProvenance }));
  if (args.includes("--out")) writeFileSync(args[args.indexOf("--out") + 1], renderDisagreements(r));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
