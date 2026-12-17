// Compares a WKWebView job report (run.mjs --out) with the Electron report of
// the same job (results/electron/, recorded by the Electron runner that KAI-084
// removed; it is in git history before that change). KAI-082 criterion 1:
// each job must match its Electron result, or the mismatch is logged with an
// owner. The jobs are deterministic, so every summary line must be identical
// (cut counts, mismatch paths, and mouse report bytes included).
// Usage: node conformance/terminal/tauri/compare.mjs <electron.json[,more.json]> <webkit.json[,more.json]> [--out diff.json]
// A comma list merges reports from split runs: their lines are concatenated
// and their final outcomes united by job name. A job run in chunks (parity
// with --fixtures) has its counts summed; its per-chunk "parity TOTAL" lines
// are left out of the line comparison, which the summed outcome replaces.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TOTAL_LINE = /^parity TOTAL: /;

export function summaries(report) {
  return report.lines.filter((l) => typeof l.summary === "string" && !TOTAL_LINE.test(l.summary)).map((l) => l.summary);
}

/** Combines two outcomes of the same job: ok by AND, counts by sum. */
export function addOutcome(a, b) {
  if (!a) return b;
  const out = { ...a, ok: a.ok === true && b.ok === true };
  for (const [key, value] of Object.entries(b)) if (key !== "ok" && typeof value === "number") out[key] = (a[key] ?? 0) + value;
  return out;
}

export function finalOutcome(report) {
  const final = report.lines.find((l) => l.final === true);
  return final ? { ok: final.ok === true, outcome: final.outcome ?? {}, error: final.error ?? null } : { ok: false, outcome: {}, error: "no final line" };
}

/** Merges reports of split runs into one report with one final line. */
export function mergeReports(reports) {
  const lines = [];
  const outcome = {};
  const errors = [];
  for (const report of reports) {
    const final = finalOutcome(report);
    if (final.error) errors.push(final.error);
    for (const [job, result] of Object.entries(final.outcome)) outcome[job] = addOutcome(outcome[job], result);
    lines.push(...report.lines.filter((l) => l.final !== true));
  }
  const ok = errors.length === 0 && Object.values(outcome).every((r) => r.ok);
  lines.push(errors.length ? { final: true, ok: false, outcome, error: errors.join("\n") } : { final: true, ok, outcome });
  return { lines };
}

/** Returns per-job verdicts and the summary lines found on one engine only. */
export function compareReports(electron, webkit) {
  const a = finalOutcome(electron);
  const b = finalOutcome(webkit);
  const jobs = [...new Set([...Object.keys(a.outcome), ...Object.keys(b.outcome)])];
  const perJob = jobs.map((job) => {
    const ea = a.outcome[job];
    const eb = b.outcome[job];
    return { job, electron_ok: ea?.ok ?? null, webkit_ok: eb?.ok ?? null, electron: ea ?? null, webkit: eb ?? null, same_outcome: JSON.stringify(ea) === JSON.stringify(eb) };
  });
  const left = summaries(electron);
  const right = summaries(webkit);
  const count = (list) => list.reduce((m, s) => m.set(s, (m.get(s) ?? 0) + 1), new Map());
  const ca = count(left);
  const cb = count(right);
  const onlyElectron = [];
  const onlyWebkit = [];
  for (const [s, n] of ca) for (let i = 0; i < n - (cb.get(s) ?? 0); i++) onlyElectron.push(s);
  for (const [s, n] of cb) for (let i = 0; i < n - (ca.get(s) ?? 0); i++) onlyWebkit.push(s);
  const match = a.error === null && b.error === null && perJob.every((j) => j.same_outcome) && onlyElectron.length === 0 && onlyWebkit.length === 0;
  return { match, electron_ok: a.ok, webkit_ok: b.ok, per_job: perJob, only_electron: onlyElectron, only_webkit: onlyWebkit, lines: { electron: left.length, webkit: right.length } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [electronPath, webkitPath] = process.argv.slice(2);
  const outAt = process.argv.indexOf("--out");
  const load = (list) => mergeReports(list.split(",").map((path) => JSON.parse(readFileSync(path, "utf8"))));
  const result = compareReports(load(electronPath), load(webkitPath));
  for (const j of result.per_job) {
    console.log(`${j.same_outcome ? "same" : "DIFF"} ${j.job}: electron ${j.electron_ok} webkit ${j.webkit_ok}`);
  }
  for (const s of result.only_electron) console.log(`only electron: ${s.split("\n")[0]}`);
  for (const s of result.only_webkit) console.log(`only webkit:   ${s.split("\n")[0]}`);
  console.log(`${result.match ? "MATCH" : "MISMATCH"}: ${result.lines.electron} electron lines, ${result.lines.webkit} webkit lines`);
  if (outAt !== -1) writeFileSync(process.argv[outAt + 1], `${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.match ? 0 : 1);
}
