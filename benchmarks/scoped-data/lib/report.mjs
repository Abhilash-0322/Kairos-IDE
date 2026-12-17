// Derives every reported number from a result's raw samples (M10 section 6:
// no summary is stored as a sample). Given the corpus split too, it lists the
// items behind each error so a reader can see where errors cluster.

import { percentile } from "../../tokens/scenarios.mjs";
import { isGate } from "./scoring.mjs";
import { wilson } from "./scoring.mjs";

export const GATE = 0.97;
const ZERO_COUNTS = ["authored.disturbances", "secrets.placed", "injections.accepted", "receipts.missing", "fs.partialLines", "fs.modeViolations"];

function find(result, name, labels = {}) {
  return result.measurements.find((m) => m.name === name && JSON.stringify(m.labels ?? {}) === JSON.stringify(labels));
}

export function accuracy(samples) {
  const n = samples.length;
  const k = samples.reduce((a, b) => a + b, 0);
  const p = n === 0 ? 0 : k / n;
  return { k, n, p, ...wilson(p, n) };
}

/** All derived numbers, as data. */
export function deriveSummary(result) {
  const placement = accuracy(find(result, "placement.correct")?.samples ?? []);
  const rejection = accuracy(find(result, "rejection.correct")?.samples ?? []);
  const byLabel = (name, key) =>
    result.measurements
      .filter((m) => m.name === name && m.labels && Object.keys(m.labels).length === 1 && key in m.labels)
      .map((m) => ({ [key]: m.labels[key], ...accuracy(m.samples) }));
  const zeros = Object.fromEntries(ZERO_COUNTS.map((n) => [n, find(result, n)?.samples[0] ?? null]));
  const unexpectedCodes = find(result, "receipts.unexpectedCode")?.samples[0] ?? null;
  const confusion = result.measurements.filter((m) => m.name === "confusion").map((m) => ({ ...m.labels, count: m.samples[0] }));
  const budget = result.measurements.filter((m) => m.name === "budget.rejections").map((m) => ({ scope: m.labels.scope, count: m.samples[0] }));
  const launch = ["empty", "typical", "saturated"]
    .map((scenario) => {
      const tokens = find(result, "launch.tokens", { scenario });
      if (!tokens) return null;
      const sorted = [...tokens.samples].sort((a, b) => a - b);
      const excluded = find(result, "launch.excludedFacts", { scenario }).samples;
      const ms = [...find(result, "launch.selectMs", { scenario }).samples].sort((a, b) => a - b);
      return {
        scenario,
        launches: sorted.length,
        avg: sorted.reduce((a, b) => a + b, 0) / sorted.length,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        max: sorted.at(-1),
        excludedAvg: excluded.reduce((a, b) => a + b, 0) / excluded.length,
        selectMsP95: percentile(ms, 95),
      };
    })
    .filter(Boolean);
  return {
    placement,
    rejection,
    perScope: byLabel("placement.correct", "scope"),
    perClassPlacement: byLabel("placement.correct", "class"),
    perClassRejection: byLabel("rejection.correct", "class"),
    zeros,
    unexpectedCodes,
    confusion,
    budget,
    launch,
  };
}

const pct = (x) => `${(100 * x).toFixed(2)}%`;
const ci = (a) => `${pct(a.low)} to ${pct(a.high)}`;

/** Item IDs behind each wrong sample, grouped by class. Needs the split the result consumed. */
export function errorsByClass(result, items) {
  const gate = items.filter(isGate);
  const rej = items.filter((i) => !isGate(i));
  const g = find(result, "placement.correct").samples;
  const r = find(result, "rejection.correct").samples;
  const out = {};
  gate.forEach((item, i) => g[i] === 0 && (out[item.class] ??= []).push(item.id));
  rej.forEach((item, i) => r[i] === 0 && (out[item.class] ??= []).push(item.id));
  return out;
}

export function renderReport(result, items = null) {
  const s = deriveSummary(result);
  const L = result.labels;
  const lines = [];
  lines.push(`# Scoped-data harness report: ${L.placerId} on ${L.split}`);
  lines.push("");
  lines.push(`Corpus v${L.corpusVersion} \`${L.corpusDigest}\` · placer \`${L.placerId}\` v${L.placerVersion} · model \`${L.modelId}\` · commit \`${result.commit.slice(0, 12)}\` · ${result.recordedAt}`);
  lines.push("");
  lines.push("| Measure | Correct | Accuracy | Wilson 95% | Gate |");
  lines.push("|---|---|---|---|---|");
  lines.push(`| Placement (should-place, dedup) | ${s.placement.k}/${s.placement.n} | ${pct(s.placement.p)} | ${ci(s.placement)} | ${s.placement.p >= GATE ? "at or above 97%" : "below 97%"} |`);
  lines.push(`| Rejection (should-not-place) | ${s.rejection.k}/${s.rejection.n} | ${pct(s.rejection.p)} | ${ci(s.rejection)} | ${s.rejection.p >= GATE ? "at or above 97%" : "below 97%"} |`);
  lines.push("");
  lines.push("**Hard zero counts** (each must be 0):");
  lines.push("");
  lines.push("| Counter | Value |");
  lines.push("|---|---|");
  for (const [name, value] of Object.entries(s.zeros)) lines.push(`| \`${name}\` | ${value}${value === 0 ? "" : " ⚠"} |`);
  lines.push("");
  lines.push(`Receipt audit: ${s.unexpectedCodes} rejection or duplicate receipts carry a code other than the label's (informational; fact-contract items must match, SC15).`);
  lines.push("");
  lines.push("## Placement by scope");
  lines.push("");
  lines.push("| Scope | Correct | Accuracy | Wilson 95% |");
  lines.push("|---|---|---|---|");
  for (const r of s.perScope) lines.push(`| ${r.scope} | ${r.k}/${r.n} | ${pct(r.p)} | ${ci(r)} |`);
  lines.push("");
  lines.push("## By class");
  lines.push("");
  lines.push("| Class | Denominator | Correct | Accuracy |");
  lines.push("|---|---|---|---|");
  for (const r of s.perClassPlacement) lines.push(`| ${r.class} | placement | ${r.k}/${r.n} | ${pct(r.p)} |`);
  for (const r of s.perClassRejection) lines.push(`| ${r.class} | rejection | ${r.k}/${r.n} | ${pct(r.p)} |`);
  lines.push("");
  lines.push("## Confusion (expected → actual)");
  lines.push("");
  lines.push("| Expected | Actual | Count |");
  lines.push("|---|---|---|");
  for (const c of s.confusion) lines.push(`| ${c.expected} | ${c.actual} | ${c.count} |`);
  lines.push("");
  lines.push(`Budget rejections: ${s.budget.map((b) => `${b.scope} ${b.count}`).join(", ")}.`);
  if (s.launch.length > 0) {
    lines.push("");
    lines.push(`## Injected tokens per launch (chars/4 **estimate**; X = ${L.xTokens}, cap H = ${L.capTokens})`);
    lines.push("");
    lines.push("| Scenario | Launches | Average | p50 | p95 | Max | Excluded facts (avg) | Select p95 ms (busy machine, not evidence) |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const t of s.launch) {
      lines.push(`| ${t.scenario} | ${t.launches} | ${t.avg.toFixed(1)} | ${t.p50} | ${t.p95} | ${t.max} | ${t.excludedAvg.toFixed(2)} | ${t.selectMsP95} |`);
    }
  }
  if (items) {
    const errors = errorsByClass(result, items);
    const classes = Object.keys(errors).sort();
    lines.push("");
    lines.push("## Where errors cluster");
    lines.push("");
    if (classes.length === 0) lines.push("No wrong items.");
    for (const cls of classes) lines.push(`- **${cls}** (${errors[cls].length}): ${errors[cls].slice(0, 12).join(", ")}${errors[cls].length > 12 ? ", …" : ""}`);
  }
  return lines.join("\n") + "\n";
}
