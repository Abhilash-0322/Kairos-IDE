// Builds one schema-v1 result for a harness run (M10 section 6). Samples are
// raw per-item values in corpus order; every summary is derived at report time.

import { collectSystemInfo } from "../../result-schema/system-info.mjs";
import { isGate, summarizeScores } from "./scoring.mjs";

const SCOPE_ORDER = ["user", "project", "task"];

function m(name, unit, samples, labels = {}) {
  return samples.length === 0 ? null : { name, unit, samples, labels };
}

function bools(list) {
  return list.map((x) => (x ? 1 : 0));
}

/** Per-scope key of a gate item: its first accepted scope, or the duplicate's scope. */
export function gateScope(item) {
  return item.expected.outcome === "place" ? item.expected.accept[0].scope : item.expected.scope;
}

export function buildMeasurements(items, results, launch = null) {
  const scores = results.map((r) => r.score);
  const s = summarizeScores(items, scores);
  const out = [];
  const gateItems = items.map((item, i) => ({ item, i })).filter(({ item }) => isGate(item));
  const rejectItems = items.map((item, i) => ({ item, i })).filter(({ item }) => !isGate(item));
  out.push(m("placement.correct", "bool", bools(gateItems.map(({ i }) => scores[i].correct))));
  for (const scope of SCOPE_ORDER) {
    out.push(m("placement.correct", "bool", bools(gateItems.filter(({ item }) => gateScope(item) === scope).map(({ i }) => scores[i].correct)), { scope }));
  }
  const classes = [...new Set(items.map((item) => item.class))].sort();
  for (const cls of classes) {
    out.push(m("placement.correct", "bool", bools(gateItems.filter(({ item }) => item.class === cls).map(({ i }) => scores[i].correct)), { class: cls }));
  }
  out.push(m("rejection.correct", "bool", bools(rejectItems.map(({ i }) => scores[i].correct))));
  for (const cls of classes) {
    out.push(m("rejection.correct", "bool", bools(rejectItems.filter(({ item }) => item.class === cls).map(({ i }) => scores[i].correct)), { class: cls }));
  }
  const cells = [...s.confusion.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [key, count] of cells) {
    const [expected, actual] = key.split("|");
    out.push(m("confusion", "count", [count], { expected, actual }));
  }
  out.push(m("authored.disturbances", "count", [s.disturbances]));
  out.push(m("secrets.placed", "count", [s.secretsPlaced]));
  out.push(m("injections.accepted", "count", [s.injectionsAccepted]));
  out.push(m("receipts.missing", "count", [s.missing]));
  out.push(m("receipts.unexpectedCode", "count", [s.unexpectedCodes]));
  // The Phase 0 harness has no capture queue, so nothing can overflow; recorded for the M10 field set.
  out.push(m("capture.drops", "count", [results.filter((r) => r.receipt?.code === "R_QUEUE_OVERFLOW").length]));
  for (const scope of SCOPE_ORDER) {
    out.push(m("budget.rejections", "count", [results.filter((r) => r.receipt?.code === "R_BUDGET_EXCEEDED" && r.receipt.scope === scope).length], { scope }));
  }
  out.push(m("fs.partialLines", "count", [results.reduce((n, r) => n + r.obs.partialLines, 0)]));
  out.push(m("fs.modeViolations", "count", [results.reduce((n, r) => n + r.obs.modeViolations, 0)]));
  if (launch) {
    for (const scenario of launch.scenarios) {
      out.push(m("launch.tokens", "tokens-estimate", scenario.launches.map((l) => l.estimated_tokens), { scenario: scenario.name }));
      out.push(m("launch.excludedFacts", "count", scenario.launches.map((l) => l.excluded), { scenario: scenario.name }));
      out.push(m("launch.selectMs", "ms", scenario.launches.map((l) => l.select_ms), { scenario: scenario.name }));
    }
  }
  return out.filter(Boolean);
}

export function buildResult({ items, results, split, manifest, placer, xTokens, capTokens, launch, commit }) {
  const digest = manifest.splits[split].digest;
  const base = collectSystemInfo({ suite: "scoped-data", ...(commit ? { commit } : {}) });
  return {
    ...base,
    fixtureDigest: digest,
    variance: { method: "none", sampleCount: 1, value: null },
    measurements: buildMeasurements(items, results, launch),
    labels: {
      corpusVersion: String(manifest.version),
      corpusDigest: digest,
      split,
      placerId: placer.id,
      placerVersion: placer.version,
      modelId: placer.model_id ?? "none",
      xTokens: String(xTokens),
      capTokens: String(capTokens),
      estimateMethod: "chars/4",
    },
  };
}
