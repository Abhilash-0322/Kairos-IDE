// ID: STR-C17
// G2, M2-C17, KAI-006 SC5: 20 consecutive functional suite runs with zero failures.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { REPO } from "../lib/harness.mjs";
import { verdict, writeResult } from "./common.mjs";

export async function run({ args }) {
  const total = args.includes("--repeat") ? Number(args[args.indexOf("--repeat") + 1]) : 20;
  // Time-boxed: stop at the first failed run, and never hold the machine lock past --max-minutes.
  const maxMinutes = args.includes("--max-minutes") ? Number(args[args.indexOf("--max-minutes") + 1]) : 120;
  const perRunMs = args.includes("--run-minutes") ? Number(args[args.indexOf("--run-minutes") + 1]) * 60_000 : 15 * 60_000;
  const deadline = performance.now() + maxMinutes * 60_000;
  console.log(`  G2: up to ${total} runs, ${perRunMs / 60_000} min each, stops at first failure or after ${maxMinutes} min`);
  const files = ["test/pty-conformance.test.mjs"];
  const durations = [];
  const outcomes = [];
  for (let i = 1; i <= total; i += 1) {
    if (performance.now() + perRunMs > deadline) {
      console.log(`  stopping before run ${i}: --max-minutes ${maxMinutes} reached`);
      break;
    }
    const started = performance.now();
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...files], { cwd: join(REPO, "conformance"), encoding: "utf8", env: process.env, timeout: perRunMs });
    durations.push((performance.now() - started) / 1_000);
    const pass = Number(/^# pass (\d+)$/m.exec(result.stdout)?.[1] ?? 0);
    const fail = Number(/^# fail (\d+)$/m.exec(result.stdout)?.[1] ?? 0);
    const failed = [...result.stdout.matchAll(/^\s*not ok \d+ - ([A-Z]{2}-\d{2}[^\n]*)$/gm)].map((m) => m[1].slice(0, 80));
    const errors = failureErrors(result.stdout ?? "");
    outcomes.push({ run: i, status: result.status, pass, fail, failed, errors });
    console.log(`  run ${i}/${total}: ${pass} pass, ${fail} fail${result.signal ? ` (killed by ${result.signal} at the run cap)` : ""} ${failed.join("; ")}`);
    for (const error of errors) {
      console.log(`    ${error}`);
    }
    if (result.status !== 0 || fail > 0) {
      break;
    }
  }
  const ok = outcomes.length === total && outcomes.every((o) => o.status === 0 && o.fail === 0 && o.pass > 0);
  const file = writeResult({
    gate: "G2",
    pass: ok,
    primary: "suite-duration",
    measurements: [{ name: "suite-duration", unit: "s", samples: durations.map((d) => Number(d.toFixed(1))) }, { name: "failures", unit: "count", samples: outcomes.map((o) => o.fail) }],
    labels: { runs: String(total), failed: JSON.stringify(outcomes.filter((o) => o.fail > 0)) },
  });
  return verdict("G2", ok, `${outcomes.filter((o) => o.status === 0 && o.fail === 0).length}/${total} consecutive runs clean`, file);
}

/** The error text TAP prints under each failed test ID, so a failed run says why, not only which. */
function failureErrors(stdout) {
  const lines = stdout.split("\n");
  const errors = [];
  for (let i = 0; i < lines.length; i += 1) {
    const id = /^\s*not ok \d+ - ([A-Z]{2}-\d{2})/.exec(lines[i])?.[1];
    if (!id) {
      continue;
    }
    for (let j = i + 1; j < Math.min(lines.length, i + 40); j += 1) {
      const match = /^\s*error: (.*)$/.exec(lines[j]);
      if (match) {
        // A YAML block scalar continues while lines are indented deeper than its key.
        const indent = /^\s*/.exec(lines[j])[0].length;
        const block = [];
        for (let k = j + 1; k < lines.length && /^\s*/.exec(lines[k])[0].length > indent && block.length < 3; k += 1) {
          block.push(lines[k].trim());
        }
        const text = match[1] === "|-" || match[1] === "|" ? block.join(" ") : match[1];
        errors.push(`${id}: ${text.slice(0, 300)}`);
        break;
      }
    }
  }
  return errors;
}
