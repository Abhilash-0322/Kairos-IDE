// Proves the suite can fail (KAI-006 SC4, GATES.md G16): runs each fault's named
// tests against the fake host, then the same tests against the bare candidate.
// Usage: node conformance/pty/run-faults.mjs [--backend node|rust] [--out <file.md>]
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const args = process.argv.slice(2);
const backend = args.includes("--backend") ? args[args.indexOf("--backend") + 1] : "node";
const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : null;

// GATES.md section 6: each fault and the functional tests it must fail.
const FAULTS = {
  "drop-final-chunk": ["EX-07"],
  "reorder-resize": ["RS-01", "RS-02"],
  "leak-child": ["EX-04"],
  "ignore-pause": ["ST-06"],
  "hang-terminate": ["EX-03", "EX-04"],
};

function run(host, ids) {
  const files = ["test/pty-conformance.test.mjs"];
  const pattern = ids.map((id) => `^${id} `).join("|");
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=${pattern}`, ...files], {
    cwd: join(REPO, "conformance"),
    encoding: "utf8",
    env: { ...process.env, KAIROS_PTY_HOST: host, KAIROS_PTY_FAKE_BACKEND: backend },
    timeout: 300_000,
  });
  const output = `${result.stdout}${result.stderr}`;
  const failed = [...output.matchAll(/^\s*not ok \d+ - ((?:[A-Z]{2})-\d{2})\b.*$/gm)].map((m) => m[1]);
  const passed = [...output.matchAll(/^\s*ok \d+ - ((?:[A-Z]{2})-\d{2})\b.*$/gm)].map((m) => m[1]);
  // Failure messages name the M2 clause they broke; keep the distinct ones.
  const reasons = [...new Set([...output.matchAll(/^.*?((?:timed out|M2[- ]|AU-01|O\d:).*)$/gm)].map((m) => m[1].replace(/'$/, "").slice(0, 200)))];
  return { status: result.status, failed, passed, reasons, output };
}

const lines = [`# SC4 fault evidence (backend: ${backend})`, "", `Recorded ${new Date().toISOString()} on ${process.platform}-${process.arch}, Node ${process.versions.node}.`, ""];
lines.push("| Fault | Named tests | Fake host: failed | Bare candidate: passed | Verdict |", "|---|---|---|---|---|");
let ok = true;
const details = [];
for (const [fault, ids] of Object.entries(FAULTS)) {
  const faulty = run(`fake:${fault}`, ids);
  const bare = run(backend, ids);
  const caught = ids.some((id) => faulty.failed.includes(id));
  const clean = ids.every((id) => bare.passed.includes(id)) && bare.failed.length === 0;
  const verdict = caught && clean ? "fault detected" : caught ? "detected, but the bare run also failed" : "NOT DETECTED";
  ok &&= caught && clean;
  lines.push(`| \`${fault}\` | ${ids.join(", ")} | ${faulty.failed.join(", ") || "none"} | ${bare.passed.join(", ") || "none"} | ${verdict} |`);
  details.push(`## ${fault}`, "", "First failure lines from the fake-host run:", "", "```", ...faulty.reasons.slice(0, 6), "```", "");
  console.log(`${verdict.padEnd(40)} ${fault}: fake failed [${faulty.failed}] bare passed [${bare.passed}]`);
}
lines.push("", ...details);
if (out) {
  writeFileSync(out, `${lines.join("\n")}\n`);
}
process.exit(ok ? 0 : 1);
