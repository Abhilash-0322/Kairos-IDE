// R2 budget-suite evaluator core (KAI-117, docs/modules/m11-reports.md
// sections 7.2 and 7.4). Pure functions over parsed result files, so tests can
// seed results in a temporary directory. The CLI is benchmarks/budget/evaluate.mjs.
//
// Rules:
// - Statistics come from raw `measurements[].samples`, never a harness summary.
//   Percentiles are nearest-rank: sorted[ceil(q * n) - 1].
// - Dispositions: met, band (over budget, within bandFactor), tuning (beyond
//   it), regression, unmeasured, proxy, plus invalid (a matching result fails
//   validation). Budget misses never fail the evaluation; regression and
//   invalid do.
// - Regression compares the newest stable result with the previous stable
//   result on the same hardware and the same comparability key (proxy kind and
//   comparableOn labels). A result with CV over regression.unstableCv can
//   neither regress a row nor clear one: it is skipped as evidence.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { validateResult } from "../../result-schema/validate.mjs";
import { cv, mean, percentile, REPO_ROOT } from "./common.mjs";

export const BUDGETS_PATH = join(REPO_ROOT, "benchmarks/budget/budgets.json");
export const SUITE = "budget-suite";

/** Worst first: the row disposition is its worst check's. */
export const SEVERITY = ["invalid", "regression", "tuning", "band", "unmeasured", "proxy", "met"];
export const FAILING = new Set(["invalid", "regression"]);

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function loadBudgets(path = BUDGETS_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function displayPath(path) {
  const rel = relative(REPO_ROOT, path);
  return rel.startsWith("..") || isAbsolute(rel) ? path : rel;
}

/** One value from raw samples. */
export function statistic(name, samples) {
  if (samples.length === 0) {
    throw new Error("statistic of no samples");
  }
  switch (name) {
    case "mean":
      return mean(samples);
    case "median":
      return percentile(samples, 50);
    case "p95":
      return percentile(samples, 95);
    case "p99":
      return percentile(samples, 99);
    case "max":
      return Math.max(...samples);
    case "min":
      return Math.min(...samples);
    case "percentTrue":
      return mean(samples) * 100;
    default:
      throw new Error(`unknown statistic ${name}`);
  }
}

/** Which way is worse: lower-is-better for < and <=, higher-is-better for > and >=. */
export function betterOf(check) {
  if (check.better) {
    return check.better;
  }
  return check.comparator === ">=" || check.comparator === ">" ? "higher" : "lower";
}

export function budgetText(check) {
  if (check.kind === "correctness") {
    return "every run passes";
  }
  if (check.kind === "tracked") {
    return "none (tracked)";
  }
  return `${check.comparator} ${check.value} ${check.unit}`;
}

/** met, band, or tuning for a value against a budget check. */
export function budgetStatus(value, check, bandFactor = 2) {
  const { comparator, value: limit } = check;
  if (check.bandBasis === "complement-100") {
    // ">= 97%" read as "error rate <= 3%"; the band is 2x the allowed error.
    const error = 100 - value;
    const allowed = 100 - limit;
    if (comparator === ">=" ? error <= allowed : error < allowed) return "met";
    return error <= allowed * bandFactor ? "band" : "tuning";
  }
  switch (comparator) {
    case "<":
      return value < limit ? "met" : value <= limit * bandFactor ? "band" : "tuning";
    case "<=":
      return value <= limit ? "met" : value <= limit * bandFactor ? "band" : "tuning";
    case ">=":
      return value >= limit ? "met" : value >= limit / bandFactor ? "band" : "tuning";
    case ">":
      return value > limit ? "met" : value >= limit / bandFactor ? "band" : "tuning";
    default:
      throw new Error(`unknown comparator ${comparator}`);
  }
}

/** Reads every *.json directly in <root>/<suite>/ (preflight reports skipped). */
export function readSuiteFiles(root, suite, { tracked = null } = {}) {
  const dir = join(root, suite);
  if (!existsSync(dir)) {
    return [];
  }
  const files = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json") || name.startsWith("preflight")) continue;
    const path = join(dir, name);
    if (tracked && !tracked.has(path)) continue;
    const bytes = readFileSync(path);
    const file = { path, name, sha256: sha256(bytes), result: null, valid: false, errors: [] };
    try {
      file.result = JSON.parse(bytes.toString("utf8"));
    } catch (error) {
      file.errors = [`not JSON: ${error.message}`];
      files.push(file);
      continue;
    }
    const { valid, errors } = validateResult(file.result);
    file.valid = valid;
    file.errors = errors;
    files.push(file);
  }
  return files;
}

function labelsMatch(labels, want = {}, absent = []) {
  for (const [key, value] of Object.entries(want)) {
    if (labels?.[key] !== value) return false;
  }
  return absent.every((key) => labels?.[key] === undefined);
}

function proxyOf(check, file, measurements) {
  if (check.proxy) return check.proxy;
  const labels = [file.result.labels ?? {}, ...measurements.map((m) => m.labels ?? {})];
  const found = labels.map((l) => l.disposition).find((d) => typeof d === "string" && d.startsWith("proxy"));
  return found ?? null;
}

/** The measurements of one valid file that feed a check, or null when the file does not match. */
export function matchFile(check, file, hardware) {
  const src = check.source;
  const r = file.result;
  if (!file.valid || r.suite !== src.suite || r.hardware.model !== hardware) return null;
  if (!labelsMatch(r.labels ?? {}, src.fileLabels)) return null;
  if (check.kind === "correctness") {
    const result = r.labels?.result;
    return result === "pass" || result === "fail" ? [] : null;
  }
  const measurements = r.measurements.filter(
    (m) => m.name === src.measurement && labelsMatch({ ...(r.labels ?? {}), ...(m.labels ?? {}) }, src.labels, src.labelsAbsent),
  );
  return measurements.length > 0 ? measurements : null;
}

/** An invalid or unparseable file that would plausibly feed the check. */
function invalidMatches(check, file, hardware) {
  if (file.valid) return false;
  const r = file.result;
  if (!r || typeof r !== "object") return true;
  if (r.suite !== undefined && r.suite !== check.source.suite) return false;
  if (r.hardware?.model !== undefined && r.hardware.model !== hardware) return false;
  return labelsMatch(r.labels ?? {}, check.source.fileLabels);
}

/** Contiguous batches, as benchmarks/latency/lib.mjs splits them. */
export function splitBatches(values, batches) {
  const size = Math.ceil(values.length / Math.max(1, Math.min(batches, values.length)));
  const out = [];
  for (let at = 0; at < values.length; at += size) out.push(values.slice(at, at + size));
  return out;
}

/** Groups matching files into evidence units, newest first. */
export function evidenceUnits(check, files, hardware, regression) {
  const matched = [];
  for (const file of files) {
    const measurements = matchFile(check, file, hardware);
    if (measurements) matched.push({ file, measurements });
  }
  const groups = new Map();
  for (const entry of matched) {
    const key = check.source.group === "commit" ? entry.file.result.commit : entry.file.path;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const units = [...groups.values()].map((entries) => buildUnit(check, entries, regression));
  return units.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt) || b.sources[0].path.localeCompare(a.sources[0].path));
}

function buildUnit(check, entries, regression) {
  entries.sort((a, b) => b.file.result.recordedAt.localeCompare(a.file.result.recordedAt));
  const recordedAt = entries[0].file.result.recordedAt;
  const sources = entries.map(({ file }) => ({ path: file.path, sha256: file.sha256, commit: file.result.commit, recordedAt: file.result.recordedAt, quietState: file.result.labels?.quietState ?? "unrecorded" }));
  const proxy = entries.map(({ file, measurements }) => proxyOf(check, file, measurements)).find(Boolean) ?? null;
  const fileLabels = entries[0].file.result.labels ?? {};
  const key = JSON.stringify([proxy ?? "", ...(check.source.comparableOn ?? []).map((k) => fileLabels[k] ?? null)]);
  if (check.kind === "correctness") {
    const samples = entries.map(({ file }) => (file.result.labels.result === "pass" ? 1 : 0));
    return { recordedAt, sources, proxy, key, samples, unit: "pass", value: Math.min(...samples), pass: samples.every((s) => s === 1), cv: 0, unstable: false };
  }
  const samples = entries.flatMap(({ measurements }) => measurements.flatMap((m) => m.samples));
  // Runs for the spread: a measurement's `run` label; else its `batches` label split into
  // contiguous batches (benchmarks/latency splitBatches); else one run per file.
  const runs = new Map();
  const add = (key, samples) => {
    if (!runs.has(key)) runs.set(key, []);
    runs.get(key).push(...samples);
  };
  for (const { file, measurements } of entries) {
    measurements.forEach((m, index) => {
      const batches = Number(m.labels?.batches);
      if (m.labels?.run === undefined && Number.isInteger(batches) && batches >= 2) {
        splitBatches(m.samples, batches).forEach((batch, b) => add(`${file.path}#m${index}b${b}`, batch));
      } else {
        add(`${file.path}#${m.labels?.run ?? ""}`, m.samples);
      }
    });
  }
  const regStat = check.regressionStatistic ?? "median";
  const recomputedCv = runs.size >= 2 ? cv([...runs.values()].map((s) => statistic(regStat, s))) : null;
  const reported = entries.map(({ file }) => file.result.variance).filter((v) => v.method === "cv" && typeof v.value === "number").map((v) => v.value);
  const reportedCv = reported.length > 0 ? Math.max(...reported) : null;
  // Recomputed from raw samples when the runs are known; the harness's own value otherwise.
  const spread = recomputedCv ?? reportedCv ?? 0;
  return {
    recordedAt,
    sources,
    proxy,
    key,
    samples,
    unit: entries[0].measurements[0].unit,
    value: statistic(check.statistic, samples),
    regressionValue: statistic(regStat, samples),
    cv: spread,
    recomputedCv,
    reportedCv,
    unstable: spread > regression.unstableCv,
  };
}

/** Whether `next` is worse than `prev` by more than the noise allowance (section 7.4). */
export function regressed(prevValue, nextValue, better, cvValue, regression) {
  const fraction = Math.max(regression.minRelative, regression.cvMultiplier * cvValue);
  const allowance = fraction * Math.abs(prevValue);
  const worse = better === "lower" ? nextValue - prevValue : prevValue - nextValue;
  return { regressed: worse > allowance, allowance, fraction, worse };
}

/** Evaluates one check against the files of its suite. */
export function evaluateCheck(row, check, files, { hardware, bandFactor, regression }) {
  const base = { rowId: row.id, checkId: check.id, kind: check.kind, gate: row.gate, metric: check.metric, budget: budgetText(check), statisticName: check.statistic ?? "allPass", suite: check.source.suite };
  const invalid = files.filter((file) => invalidMatches(check, file, hardware));
  if (invalid.length > 0) {
    return { ...base, disposition: "invalid", note: `invalid result: ${invalid.map((f) => `${displayPath(f.path)} (${f.errors.slice(0, 3).join("; ")})`).join(", ")}`, sources: invalid.map((f) => ({ path: f.path, sha256: f.sha256 })) };
  }
  const units = evidenceUnits(check, files, hardware, regression);
  if (units.length === 0) {
    return { ...base, disposition: "unmeasured", note: `no ${check.source.suite} result on ${hardware}` };
  }
  const stable = units.filter((u) => !u.unstable);
  const evidence = stable[0];
  const newestUnstable = units[0].unstable ? units[0] : null;
  if (!evidence) {
    return { ...base, disposition: "unmeasured", note: `only unstable results (CV ${units[0].cv.toFixed(3)} > ${regression.unstableCv}); an unstable result cannot support a gate`, newestUnstable, unit: units[0].unit };
  }
  const previous = stable.slice(stable.indexOf(evidence) + 1).find((u) => u.key === evidence.key) ?? null;
  const record = { ...base, evidence, previous, newestUnstable, unit: evidence.unit, valueUnit: check.kind === "correctness" ? "pass" : (check.unit ?? evidence.unit), value: evidence.value, proxy: evidence.proxy, proxyNote: check.proxyNote };
  if (check.kind === "correctness") {
    if (!evidence.pass && previous?.pass) {
      return { ...record, disposition: "regression", note: "a run failed; the previous result passed every run" };
    }
    if (!evidence.pass) {
      return { ...record, disposition: evidence.proxy ? "proxy" : "tuning", note: previous ? "a run failed; the previous result also failed" : "a run failed; no previous result" };
    }
    return { ...record, disposition: evidence.proxy ? "proxy" : "met" };
  }
  if (previous) {
    const cvValue = Math.max(evidence.cv, previous.cv);
    const verdict = regressed(previous.regressionValue, evidence.regressionValue, betterOf(check), cvValue, regression);
    record.regression = { ...verdict, statistic: check.regressionStatistic ?? "median", prevValue: previous.regressionValue, nextValue: evidence.regressionValue, cv: cvValue };
    if (verdict.regressed) {
      return { ...record, disposition: "regression", note: `${record.regression.statistic} ${fmt(previous.regressionValue)} -> ${fmt(evidence.regressionValue)} ${record.valueUnit}, allowance ${fmt(verdict.allowance)}` };
    }
  }
  const status = check.kind === "budget" ? budgetStatus(evidence.value, check, bandFactor) : null;
  if (evidence.proxy) {
    const note = status === null ? "proxy; tracked for regression" : status === "met" ? "proxy under budget: never satisfies the gate" : `proxy already ${status === "band" ? "over budget" : "over 2x budget"}: red flag, the full product can only cost more`;
    return { ...record, disposition: "proxy", budgetStatus: status, note };
  }
  if (status === null) {
    return { ...record, disposition: "met", note: "no numeric budget; tracked for regression" };
  }
  return { ...record, disposition: status, budgetStatus: status };
}

export function fmt(value) {
  if (value === undefined || value === null) return "-";
  const abs = Math.abs(value);
  return abs >= 100 ? value.toFixed(0) : abs >= 10 ? value.toFixed(1) : abs >= 1 ? value.toFixed(2) : value.toFixed(3);
}

export function rowDisposition(records) {
  return SEVERITY.find((d) => records.some((r) => r.disposition === d)) ?? "unmeasured";
}

/**
 * Evaluates every check in budgets.json against <root>/<suite>/ results.
 * Returns { records, rows, files, exitCode }.
 */
export function evaluateAll({ budgets, root, hardware = budgets.referenceHardware, tracked = null }) {
  const cache = new Map();
  const filesOf = (suite) => {
    if (!cache.has(suite)) cache.set(suite, readSuiteFiles(root, suite, { tracked }));
    return cache.get(suite);
  };
  const options = { hardware, bandFactor: budgets.bandFactor, regression: budgets.regression };
  const records = [];
  const rows = [];
  for (const row of budgets.rows) {
    const rowRecords = row.checks.map((check) => evaluateCheck(row, check, filesOf(check.source.suite), options));
    records.push(...rowRecords);
    rows.push({ id: row.id, workload: row.workload, gate: row.gate, disposition: rowDisposition(rowRecords) });
  }
  const exitCode = records.some((r) => FAILING.has(r.disposition)) ? 1 : 0;
  return { records, rows, exitCode, hardware };
}

/** Labels for one evaluated check; every value a string (result.v1 labels). */
function recordLabels(record) {
  const labels = {
    row: record.rowId,
    check: record.checkId,
    kind: record.kind,
    gate: record.gate,
    metric: record.metric ?? "",
    budget: record.budget,
    statistic: record.statisticName,
    value: String(record.value),
    disposition: record.disposition,
    suite: record.suite,
    unit: record.valueUnit,
    sampleUnit: record.unit,
  };
  const sources = record.evidence.sources;
  labels.source = displayPath(sources[0].path);
  labels.sourceSha256 = sources[0].sha256;
  labels.sourceCommit = sources[0].commit;
  if (sources.length > 1) labels.sources = JSON.stringify(sources.map((s) => ({ path: displayPath(s.path), sha256: s.sha256 })));
  // KAI-117: the machine state the suite stamped on its sources; "quiet" only when every source was.
  const states = new Set(sources.map((s) => s.quietState ?? "unrecorded"));
  labels.quietState = states.size === 1 ? [...states][0] : states.has("busy") ? "busy" : "mixed";
  labels.cv = String(Number(record.evidence.cv.toFixed(4)));
  if (record.budgetStatus) labels.budgetStatus = record.budgetStatus;
  if (record.proxy) labels.proxy = record.proxy;
  if (record.proxyNote) labels.proxyNote = record.proxyNote;
  if (record.note) labels.note = record.note;
  if (record.previous) {
    labels.previous = displayPath(record.previous.sources[0].path);
    labels.previousSha256 = record.previous.sources[0].sha256;
  }
  if (record.regression) {
    labels.regression = JSON.stringify({ statistic: record.regression.statistic, previous: record.regression.prevValue, next: record.regression.nextValue, allowance: record.regression.allowance, cv: record.regression.cv, regressed: record.regression.regressed });
  }
  if (record.newestUnstable) labels.newestUnstable = displayPath(record.newestUnstable.sources[0].path);
  return labels;
}

/**
 * The budget-suite result.v1: one measurement per measured check, with the
 * samples its statistic came from. `base` is a collectSystemInfo() object.
 */
export function buildResult(evaluation, { base, budgetsBytes }) {
  const result = { ...base, suite: SUITE };
  const measured = evaluation.records.filter((r) => r.evidence);
  result.measurements = measured.map((record) => ({ name: record.checkId, unit: record.unit, samples: record.evidence.samples, labels: recordLabels(record) }));
  const digestInput = [sha256(budgetsBytes), ...measured.flatMap((r) => r.evidence.sources.map((s) => s.sha256)).sort()].join("\n");
  result.fixtureDigest = `sha256:${sha256(digestInput)}`;
  result.variance = { method: "none", sampleCount: 1, value: null };
  result.labels = {
    hardwareEvaluated: evaluation.hardware,
    budgets: "benchmarks/budget/budgets.json",
    budgetsSha256: sha256(budgetsBytes),
    dispositions: JSON.stringify(Object.fromEntries(evaluation.records.map((r) => [r.checkId, r.disposition]))),
    rowDispositions: JSON.stringify(Object.fromEntries(evaluation.rows.map((r) => [r.id, r.disposition]))),
    unmeasured: JSON.stringify(evaluation.records.filter((r) => !r.evidence).map((r) => ({ check: r.checkId, disposition: r.disposition, note: r.note ?? "" }))),
    result: evaluation.exitCode === 0 ? "pass" : "fail",
  };
  return result;
}

/** A plain-text table for people. */
export function formatTable(evaluation) {
  const header = ["Row", "Check", "Budget", "Value", "Disposition", "Source / note"];
  const lines = evaluation.records.map((r) => [
    r.rowId,
    r.checkId,
    r.budget,
    r.evidence ? `${fmt(r.value)} ${r.valueUnit}` : "-",
    r.disposition,
    [r.evidence ? `${displayPath(r.evidence.sources[0].path)}${r.evidence.sources.length > 1 ? ` (+${r.evidence.sources.length - 1})` : ""}` : "", r.note ?? ""].filter(Boolean).join("; "),
  ]);
  const widths = header.map((h, i) => Math.min(48, Math.max(h.length, ...lines.map((l) => l[i].length))));
  const pad = (cells) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]))).join("  ");
  const out = [pad(header), pad(widths.map((w) => "-".repeat(w)))];
  for (const line of lines) out.push(pad(line));
  out.push("");
  out.push(`Rows: ${evaluation.rows.map((r) => `${r.id}=${r.disposition}`).join(", ")}`);
  out.push(`Hardware: ${evaluation.hardware}. Exit ${evaluation.exitCode}: ${evaluation.exitCode === 0 ? "no regression, every matching result valid" : "regression or invalid result"}.`);
  return out.join("\n");
}
