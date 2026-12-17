#!/usr/bin/env node
// M6-C7 / KAI-009 SC12 kill test: a child process places facts into one file in
// a loop, and the parent SIGKILLs it at a random moment, N times. After each
// kill the file must hold only whole lines, and every line present before the
// kill must still be there. Writes only under a fresh temp directory.
//   node kill-test.mjs --kills 1000 [--out result.json]
// Heavy at 1,000 kills: run it through `pnpm run heavy`.

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CHILD = "--child";

async function child(root, start) {
  const { placeExplicit } = await import("@kairos/context");
  const ctx = {
    root,
    projects: [{ id: "kill", active: true }],
    openTasks: [],
    budgets: { user: 1 << 30, project: 1 << 30, task: 1 << 30 },
    now: () => "2026-11-10T00:00:00.000Z",
  };
  const placer = { id: "kill-test", version: "1", model_id: null, stages: {} };
  process.send?.("ready");
  for (let i = start; ; i++) {
    await placeExplicit(placer, { command_id: `k${i}`, scope: "project", target_id: "kill", text: `Kill test fact number ${i} ${"x".repeat(i % 120)}.` }, ctx);
  }
}

function lineProblems(content) {
  const problems = [];
  if (content.length > 0 && !content.endsWith("\n")) problems.push("file does not end with a newline");
  const lines = content.split("\n");
  lines.pop();
  for (const line of lines) if (!/^- Kill test fact number \d+ x*\.$/.test(line) && line !== "# Authored") problems.push(`partial or foreign line: ${JSON.stringify(line.slice(0, 60))}`);
  return { problems, lines };
}

export async function runKillTest({ kills, minMs = 2, maxMs = 40, seed = 1 }) {
  const base = await mkdtemp(join(tmpdir(), "kairos-kill-test-"));
  const file = join(base, "projects", "kill", "data.md");
  await mkdir(join(base, "projects", "kill"), { recursive: true, mode: 0o700 });
  await writeFile(file, "# Authored\n", { mode: 0o600 });
  let s = seed >>> 0;
  const rand = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const stats = { kills: 0, partialLines: 0, lostLines: 0, problems: [] };
  let prior = ["# Authored"];
  let counter = 0;
  try {
    for (let k = 0; k < kills; k++) {
      const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), CHILD, base, String(counter)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
      await new Promise((resolve, reject) => {
        proc.once("message", resolve);
        proc.once("error", reject);
        proc.once("exit", (code) => reject(new Error(`child exited early with ${code}`)));
      });
      await new Promise((r) => setTimeout(r, minMs + rand() * (maxMs - minMs)));
      proc.removeAllListeners("exit");
      const exited = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGKILL");
      await exited;
      stats.kills++;
      const { problems, lines } = lineProblems(await readFile(file, "utf8"));
      stats.partialLines += problems.length;
      stats.problems.push(...problems.slice(0, 3));
      const now = new Set(lines);
      const lost = prior.filter((l) => !now.has(l));
      stats.lostLines += lost.length;
      if (lost.length) stats.problems.push(`kill ${k}: ${lost.length} prior lines lost`);
      prior = lines;
      counter += 100_000;
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  stats.finalLines = prior.length;
  return stats;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === CHILD) return child(args[1], Number(args[2]));
  const kills = Number(args[args.indexOf("--kills") + 1] ?? 1000);
  const stats = await runKillTest({ kills: Number.isInteger(kills) && kills > 0 ? kills : 1000 });
  const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : null;
  const summary = JSON.stringify({ kills: stats.kills, partialLines: stats.partialLines, lostLines: stats.lostLines, finalLines: stats.finalLines, problems: stats.problems.slice(0, 20) }, null, 2);
  if (out) await writeFile(out, summary + "\n");
  console.log(summary);
  process.exit(stats.partialLines === 0 && stats.lostLines === 0 ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
