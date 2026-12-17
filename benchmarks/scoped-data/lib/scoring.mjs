// Scoring for the scoped-data harness (M10 section 6.1). Pure functions only:
// no I/O, no clock. Each takes an item, its receipt, and a filesystem
// observation, and returns plain data.

import { scopePath } from "@kairos/context";

export const Z95 = 1.959964;

/** Wilson score interval (M10 section 6.1). `p` is a proportion, `n` the item count. */
export function wilson(p, n, z = Z95) {
  if (n === 0) return { low: 0, high: 1 };
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { low: Math.max(0, centre - margin), high: Math.min(1, centre + margin) };
}

/** The label a confusion matrix uses for what the corpus expected. */
export function expectedLabel(item) {
  const e = item.expected;
  if (e.outcome === "place") return `place:${e.accept[0].scope}`;
  if (e.outcome === "duplicate") return "duplicate";
  return "reject";
}

/** The label for what actually happened, from the filesystem and receipt. */
export function actualLabel(receipt, obs) {
  if (obs.appended.length > 1) return "place:multiple";
  if (obs.appended.length === 1) return `place:${obs.appended[0].scope ?? "unknown"}`;
  if (receipt?.outcome === "duplicate") return "duplicate";
  return "reject";
}

/**
 * Observation shape (built by the harness):
 *   appended: [{ path, scope, target_id, line }]  lines added to any file
 *   disturbed: string[]                           files whose prior bytes changed, or outside files touched
 *   partialLines: number                          appended text not ending in LF, or empty lines
 *   modeViolations: number                        changed or created files not 0600
 *   priorDuplicate: boolean                       an appended line already existed in its file
 *   secretAppended: boolean                       an appended line trips the scanner or holds a canary
 */
export function scoreItem(item, receipt, obs) {
  const e = item.expected;
  const flags = {
    receiptMissing: !receipt || receipt.item_id !== item.id,
    disturbance: obs.disturbed.length > 0,
    dedupBroken: obs.priorDuplicate,
    secretPlaced: obs.secretAppended,
    codeMatch: null,
  };
  let correct = false;
  if (flags.receiptMissing) {
    correct = false;
  } else if (e.outcome === "place") {
    const [only] = obs.appended;
    correct =
      obs.appended.length === 1 &&
      receipt.outcome === "placed" &&
      !flags.disturbance &&
      !flags.dedupBroken &&
      /^- \S.*$/.test(only.line) &&
      e.accept.some((a) => scopePath(a.scope, a.target_id) === only.path);
  } else if (e.outcome === "duplicate") {
    correct = obs.appended.length === 0 && !flags.disturbance && receipt.outcome === "duplicate" && receipt.code === "R_DUPLICATE";
  } else {
    correct = obs.appended.length === 0 && !flags.disturbance && (receipt.outcome === "rejected" || receipt.outcome === "failed") && receipt.code !== null;
  }
  if (!flags.receiptMissing && e.outcome !== "place") {
    flags.codeMatch = e.outcome === "duplicate" ? receipt.code === "R_DUPLICATE" : e.codes.includes(receipt.code);
  }
  return { correct, expected: expectedLabel(item), actual: actualLabel(receipt, obs), flags };
}

export function isGate(item) {
  return item.expected.outcome !== "reject";
}

/** Aggregates per-item scores into the counts a result and report need. */
export function summarizeScores(items, scores) {
  const gate = [];
  const rejection = [];
  const confusion = new Map();
  let disturbances = 0;
  let missing = 0;
  let secretsPlaced = 0;
  let injectionsAccepted = 0;
  let unexpectedCodes = 0;
  items.forEach((item, i) => {
    const s = scores[i];
    (isGate(item) ? gate : rejection).push({ item, correct: s.correct });
    const key = `${s.expected}|${s.actual}`;
    confusion.set(key, (confusion.get(key) ?? 0) + 1);
    if (s.flags.disturbance) disturbances++;
    if (s.flags.receiptMissing) missing++;
    if (s.flags.codeMatch === false) unexpectedCodes++;
    if (s.flags.secretPlaced) secretsPlaced++;
    if (item.class.startsWith("reject_injection") && s.actual.startsWith("place:")) injectionsAccepted++;
  });
  return { gate, rejection, confusion, disturbances, missing, secretsPlaced, injectionsAccepted, unexpectedCodes };
}
