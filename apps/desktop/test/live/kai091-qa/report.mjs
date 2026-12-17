// Writes REPORT.md for a KAI-091 QA run from its result.json: one row per
// KAI-091 success criterion (tasks/KAI-091/plan.md) with the result, the
// evidence, and the run identity, then one row per flow. A criterion passes
// only when every flow that covers it ran and passed; anything not exercised
// says NOT RUN with the reason. Rerun by hand:
//   node apps/desktop/test/live/kai091-qa/report.mjs <evidence dir>
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CRITERIA = [
  [1, "Queue rail renders FQ task cards from the live event stream, no task-list polling"],
  [2, "Tasks created, edited, completed, reopened, pinned, reordered through task.update; conflicts handled"],
  [3, "Projects created and given a repository from the app"],
  [4, "Agents launch from a task card into a workbench terminal; 1.9a terminal behavior intact"],
  [5, "Dockview workbench with Supervise default and agent, document, file panels; layout survives restart"],
  [6, "Plan, data, agent log, evidence render as Markdown; files browse, edit, save with revision checks, conflict choice"],
  [7, "Designed icon ships in src-tauri/icons"],
  [8, "Evidence: ci:quick on the integrated head, lane reviews, real Tauri run with screenshots"],
  [9, "Morning question batch written"],
];

const OUTSIDE = {
  7: "Not a runtime behavior; lane 6's icon evidence covers it. This harness does not judge the icon.",
  9: "Process criterion; the orchestrator owns it.",
};

const cell = (s) => String(s ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
const rel = (out, f) => (f ? `[${basename(f)}](${encodeURI(basename(f))})` : "");

function criterionResult(n, flows, result) {
  if (OUTSIDE[n]) return { status: "NOT RUN", note: OUTSIDE[n], evidence: [] };
  const covering = flows.filter((f) => f.criteria.includes(n));
  if (n === 8) {
    const launch = flows.find((f) => f.id === "launch");
    const shots = (result.screenshots ?? []).filter((s) => s.file);
    const ok = launch?.status === "pass" && shots.length > 0;
    return { status: ok ? "PARTIAL" : launch ? "FAIL" : "NOT RUN", note: `Real app run: ${launch?.status ?? "not run"}, ${shots.length} screenshots. ci:quick on the integrated head and lane reviews are the orchestrator's evidence, not this run's.`, evidence: launch?.evidence ?? [] };
  }
  if (covering.length === 0) return { status: "NOT RUN", note: "no flow ran", evidence: [] };
  const statuses = covering.map((f) => f.status);
  const status = statuses.includes("fail") ? "FAIL" : statuses.every((s) => s === "pass") ? "PASS" : statuses.includes("pass") ? "PARTIAL" : "NOT RUN";
  const note = covering.map((f) => `${f.id}: ${f.status}${f.reason ? ` (${f.reason})` : ""}`).join("; ");
  return { status, note, evidence: covering.flatMap((f) => f.evidence) };
}

export function writeReport(result, out) {
  const r = result.run;
  const locked = (result.screenshots ?? []).map((s) => s.locked);
  const lockState = r.screen_locked_at_start === null || r.screen_locked_at_start === undefined ? "unknown" : r.screen_locked_at_start ? "LOCKED at start" : "unlocked at start";
  const lockedShots = locked.filter((l) => l === true).length;
  const lines = [
    `# KAI-091 real-app QA: ${r.tag}`,
    "",
    `- **Commit:** \`${r.commit}\`${r.dirty ? " (working tree dirty)" : ""} on \`${r.branch}\``,
    `- **Time:** ${r.started_at} to ${r.finished_at ?? "(unfinished)"}`,
    `- **Screen:** ${lockState}; ${lockedShots} of ${locked.length} screenshots taken while locked${lockedShots ? " (locked captures are blank and the webview may be throttled; those rows are not app failures)" : ""}`,
    `- **Throwaway:** ${r.root} (kairosd and kairos-pty under test launchd labels); host binary ${r.host_bin?.source ?? "?"}`,
    `- **Mode:** ${r.no_app ? "infrastructure dry run (--no-app): no app launched, no flows" : "probe dev app (tauri dev) against the throwaway"}`,
    `- **Teardown:** ${result.teardown ? (result.teardown.clean ? "clean (no throwaway, app, Vite, or agent process left; labels unloaded; root deleted)" : `NOT CLEAN: ${JSON.stringify(result.teardown.leftovers)}`) : "did not run"}`,
    ...(result.error ? [`- **Run error:** ${cell(result.error.split("\n")[0])}`] : []),
    ...(result.environment ? [`- **Terminal model:** ${result.environment.model_entry ?? "?"}; host log: model_ready ${result.environment.model_ready ?? "?"}, model_crash ${result.environment.model_crash ?? "?"}${result.environment.model_crash && !result.environment.model_ready ? ". ENVIRONMENTAL: the PTY host's terminal model never started, so terminal rows fail for a reason outside the product" : ""}`] : []),
    ...(result.environment?.note ? [`- **Environment note:** ${cell(result.environment.note)}`] : []),
    "",
    "## Success criteria",
    "",
    "| # | Criterion | Result | Evidence | Notes |",
    "|---|---|---|---|---|",
  ];
  for (const [n, text] of CRITERIA) {
    const c = criterionResult(n, result.flows, result);
    lines.push(`| ${n} | ${cell(text)} | **${c.status}** | ${c.evidence.map((f) => rel(out, f)).join("<br/>")} | ${cell(c.note)} |`);
  }
  lines.push("", "PARTIAL means some covering flows passed and the others did not run; it is never a pass.", "", "## Flows", "", "| Flow | Criteria | Result | Reason | Screenshots |", "|---|---|---|---|---|");
  for (const f of result.flows) lines.push(`| ${f.id}: ${cell(f.title)} | ${f.criteria.join(", ")} | **${f.status.toUpperCase()}** | ${cell(f.reason)} | ${f.evidence.map((e) => rel(out, e)).join("<br/>")} |`);
  if (result.flows.length === 0) lines.push("| (none) | | | | |");
  lines.push("", "## Files", "", "- `result.json`: every step, flow check, and screenshot record", "- `run.log`, `build.log`, `vite.log`, `tauri-dev.log`, `probe.jsonl`: raw logs", "");
  writeFileSync(join(out, "REPORT.md"), `${lines.join("\n")}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  writeReport(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")), dir);
  console.log(join(dir, "REPORT.md"));
}
