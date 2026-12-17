// KAI-046 check 5: the coverage map. Runs every workspace's tests with Node's test
// coverage on, parses the report, and lists the error-handling branches no test
// reaches. Run through `pnpm run heavy` (machine safety, one heavy job at a time):
//   pnpm run heavy --label coverage-map -- node scripts/coverage-map.mjs --out <dir>
// Writes coverage-map.json (machine-readable) and coverage-map.md (the map) to <dir>.
// Coverage is of built dist/ files, because that is what the tests load; the map
// names the src/ path each dist file compiles from, with line numbers from dist
// (tsc keeps control flow on the same lines).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function parseArgs(argv) {
  const options = { out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") options.out = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!options.out) throw new Error("usage: node scripts/coverage-map.mjs --out <dir>");
  return options;
}

const groups = ["apps", "services", "packages"];
const workspaces = [
  ...groups.flatMap((group) => readdirSync(join(root, group)).map((name) => `${group}/${name}`)),
  "conformance",
  "benchmarks",
  "scripts",
].filter((workspace) => existsSync(join(root, workspace, "test")));

/** Lines whose uncovered branches are error handling: what recovery code looks like. */
const ERROR_PATTERN = /\bcatch\b|\bthrow\b|RAISE|failWith|refuse\(|reject\(|lostError|StartupError|LayoutError/;

function runCoverage(workspace) {
  const run = spawnSync(process.execPath, ["--test", "--experimental-test-coverage", "test/**/*.test.mjs"], {
    cwd: join(root, workspace),
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "" },
    maxBuffer: 256 * 1024 * 1024,
  });
  return run;
}

/** Parses the "start/end of coverage report" table, rebuilding paths from indentation. */
function parseReport(output) {
  const rows = [];
  const dirs = []; // stack of { indent, name }
  let inReport = false;
  let totals = null;
  for (const raw of output.split("\n")) {
    const line = raw.replace(/^ℹ /, "").replace(/\s+$/, "");
    if (/start of coverage report/.test(line)) {
      inReport = true;
      continue;
    }
    if (/end of coverage report/.test(line)) break;
    if (!inReport || !line.includes("|")) continue;
    const [namePart, linePct, branchPct, funcsPct, uncovered] = line.split("|").map((s) => s.trimEnd());
    const name = namePart.trim();
    if (name === "file" || name.startsWith("---")) continue;
    const indent = namePart.length - namePart.trimStart().length;
    while (dirs.length > 0 && dirs.at(-1).indent >= indent) dirs.pop();
    if (name === "all files") {
      totals = { line: Number(linePct), branch: Number(branchPct), funcs: Number(funcsPct) };
      continue;
    }
    if (linePct.trim() === "") {
      dirs.push({ indent, name });
      continue;
    }
    rows.push({
      path: [...dirs.map((d) => d.name), name].join("/"),
      line: Number(linePct),
      branch: Number(branchPct),
      funcs: Number(funcsPct),
      uncovered: (uncovered ?? "").trim(),
    });
  }
  return { rows, totals };
}

/** Expands "25-26 89-91" into line numbers. */
function expandRanges(ranges) {
  const lines = [];
  for (const part of ranges.split(/\s+/).filter(Boolean)) {
    const [a, b] = part.split("-").map(Number);
    for (let n = a; n <= (b ?? a); n += 1) lines.push(n);
  }
  return lines;
}

/**
 * A coverage row's path is relative to the workspace and may point into a sibling
 * package (`../domain/dist/errors.js`) when a test loads a dependency's dist.
 * Normalize it to a repo-relative path; a `dist/x.js` maps to the `src/x.ts` it
 * compiles from, anything else is a plain script and names itself.
 */
function labels(workspace, rowPath) {
  const dist = join(workspace, rowPath);
  const src = dist.includes(`${sep}dist${sep}`) ? dist.replace(`${sep}dist${sep}`, `${sep}src${sep}`).replace(/\.js$/, ".ts") : dist;
  return { dist, src };
}

function main() {
  const { out } = parseArgs(process.argv.slice(2));
  mkdirSync(out, { recursive: true });
  const startedAt = new Date().toISOString();
  const results = [];
  for (const workspace of workspaces) {
    const run = runCoverage(workspace);
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    if (run.status !== 0 && !/start of coverage report/.test(output)) {
      console.log(`FAIL ${workspace}: tests exited ${run.status}; coverage unusable`);
      results.push({ workspace, error: `tests exited ${run.status}`, files: [], totals: null });
      continue;
    }
    const { rows, totals } = parseReport(output);
    const files = [];
    for (const row of rows) {
      if (row.branch === 100 && row.line === 100) continue;
      const { dist, src } = labels(workspace, row.path);
      const absolute = join(root, dist);
      if (!existsSync(absolute)) continue;
      const source = readFileSync(absolute, "utf8").split("\n");
      const uncoveredLines = expandRanges(row.uncovered);
      const errorLines = uncoveredLines
        .filter((n) => n <= source.length && ERROR_PATTERN.test(source[n - 1]))
        .map((n) => ({ line: n, text: source[n - 1].trim() }));
      files.push({ dist, src, line: row.line, branch: row.branch, funcs: row.funcs, uncovered: row.uncovered, errorLines });
    }
    files.sort((a, b) => a.branch - b.branch || a.src.localeCompare(b.src));
    const uncoveredErrors = files.reduce((n, f) => n + f.errorLines.length, 0);
    console.log(`${workspace}: ${files.length} files below full coverage, ${uncoveredErrors} uncovered error-handling lines`);
    results.push({ workspace, totals, files });
  }

  const json = { startedAt, finishedAt: new Date().toISOString(), node: process.version, root, results };
  writeFileSync(join(out, "coverage-map.json"), `${JSON.stringify(json, null, 2)}\n`);

  const md = ["# Coverage map: uncovered error-handling branches", ""];
  md.push(`Started ${startedAt} on Node ${process.version}. One heavy job, every workspace, \`node --test --experimental-test-coverage\`.`);
  md.push("Coverage is of built `dist/` (what the tests load); `src` names the file each dist file compiles from. Line numbers are dist lines.");
  md.push("A workspace's run also covers the dependency dist files its tests load, so one file can appear under several workspaces with different uncovered ranges.");
  md.push("Host-dependent kairosd rows skip without `KAIROS_PTY_BIN`, matching ci:local; the map shows what the standard gate covers.");
  md.push("A line counts as error handling when it matches `catch`, `throw`, `RAISE`, `failWith`, `refuse(`, `reject(`, `lostError`, `StartupError`, or `LayoutError`.");
  md.push("");
  md.push("| Workspace | files < 100% | uncovered error-handling lines |");
  md.push("| --- | ---: | ---: |");
  for (const r of results) {
    if (r.error) md.push(`| ${r.workspace} | tests failed (${r.error}) | - |`);
    else md.push(`| ${r.workspace} | ${r.files.length} | ${r.files.reduce((n, f) => n + f.errorLines.length, 0)} |`);
  }
  md.push("");
  for (const r of results) {
    if (r.error || r.files.length === 0) continue;
    md.push(`## ${r.workspace}`);
    md.push("");
    for (const f of r.files) {
      md.push(`- \`${f.src}\` — line ${f.line}%, branch ${f.branch}%, funcs ${f.funcs}% (uncovered: ${f.uncovered || "none listed"})`);
      for (const e of f.errorLines) md.push(`  - dist:${e.line} \`${e.text}\``);
    }
    md.push("");
  }
  writeFileSync(join(out, "coverage-map.md"), `${md.join("\n")}\n`);
  console.log(`wrote ${join(out, "coverage-map.json")} and coverage-map.md`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

export { parseReport, expandRanges };
