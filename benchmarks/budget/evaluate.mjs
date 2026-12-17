#!/usr/bin/env node
// R2 budget-suite evaluator (KAI-117, outline 4.4; docs/modules/m11-reports.md
// sections 7.2 and 7.4). Reads the newest result behind every check in
// budgets.json (a verbatim copy of master plan §5.2) on the reference hardware,
// recomputes each statistic from raw samples, assigns a disposition, and
// compares with the previous comparable result for regression.
//
// Exit 1 only when a check is `regression` or a matching result is invalid.
// A budget miss (band or tuning) never fails: perf figures are targets, not
// gates (the maintainer 2026-11-18). Usage errors exit 2.
//
// Usage: node benchmarks/budget/evaluate.mjs [--results <dir>] [--budgets <file>]
//          [--hardware Mac16,8] [--committed-only] [--out <file>] [--commit-result]
// --out writes the budget-suite result.v1 to <file>. --commit-result writes it to
// <results>/budget-suite/<yyyy-mm-dd>-<lane>-<short-sha>[-hhmmss].json for committing.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateResult } from "../result-schema/validate.mjs";
import { parseArgs, REPO_ROOT, RESULTS_DIR, startResult } from "./lib/common.mjs";
import { BUDGETS_PATH, buildResult, evaluateAll, formatTable, SUITE } from "./lib/evaluate-lib.mjs";

const abs = (path) => (isAbsolute(path) ? path : resolve(process.cwd(), path));

/** git-tracked files under `root`, as absolute paths. */
function trackedFiles(root) {
  const out = execFileSync("git", ["ls-files", "-z", "--full-name", "--", root], { cwd: REPO_ROOT, encoding: "utf8" });
  return new Set(out.split("\0").filter(Boolean).map((name) => join(REPO_ROOT, name)));
}

/** <root>/budget-suite/<yyyy-mm-dd>-<lane>-<short-sha>[-hhmmss].json; never an existing file. */
export function committedPath(root, result) {
  const base = join(root, SUITE, `${result.recordedAt.slice(0, 10)}-${result.platform.lane}-${result.commit.slice(0, 7)}`);
  return existsSync(`${base}.json`) ? `${base}-${result.recordedAt.slice(11, 19).replaceAll(":", "")}.json` : `${base}.json`;
}

function write(path, result) {
  if (existsSync(path)) {
    throw new Error(`refusing to overwrite ${path}; a correction is a new run`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
}

export function main(argv = process.argv.slice(2), { log = console.log, base = null } = {}) {
  const options = parseArgs(argv, { results: RESULTS_DIR, budgets: BUDGETS_PATH, hardware: "", out: "", commitResult: false, committedOnly: false });
  const root = abs(options.results);
  const budgetsBytes = readFileSync(abs(options.budgets));
  const budgets = JSON.parse(budgetsBytes.toString("utf8"));
  const hardware = options.hardware || budgets.referenceHardware;
  const tracked = options.committedOnly ? trackedFiles(root) : null;
  const evaluation = evaluateAll({ budgets, root, hardware, tracked });
  log(formatTable(evaluation));
  if (options.out || options.commitResult) {
    const result = buildResult(evaluation, { base: base ?? startResult(SUITE), budgetsBytes });
    const { valid, errors } = validateResult(result);
    if (!valid) {
      throw new Error(`budget-suite result failed schema validation:\n  ${errors.join("\n  ")}`);
    }
    const paths = [];
    if (options.out) paths.push(abs(options.out));
    if (options.commitResult) paths.push(committedPath(root, result));
    for (const path of paths) {
      write(path, result);
      log(`wrote ${path}`);
    }
  }
  return evaluation.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(main());
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  }
}
