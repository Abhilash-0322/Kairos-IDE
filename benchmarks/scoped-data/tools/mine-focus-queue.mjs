#!/usr/bin/env node
// Mines raw scoped-data candidates from a Focus Queue support directory
// (KAI-009 R5). Output is UNSCRUBBED-BY-HAND and must stay outside the
// repository: the tool refuses an --out inside it. Only an automatic first-pass
// scrub runs here (emails, home paths, listed names); a person or agent still
// reviews every candidate against RUBRIC.md section 6 before it enters the corpus.
//
// Usage: node mine-focus-queue.mjs --support <dir> --out <dir> [--names <file>] [--log-per-task 3]
//   --names: a file outside the repository, one personal name per line, replaced by "the user".

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

const PREFIX_PROJECT = { KAI: "kairos", FOC: "focus-queue", ECC: "ecc", OTH: "other", DEM: "other" };

function parseArgs(argv) {
  const out = { logPerTask: 3 };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--support") out.support = resolve(value);
    else if (flag === "--out") out.out = resolve(value);
    else if (flag === "--names") out.names = resolve(value);
    else if (flag === "--log-per-task") out.logPerTask = Number(value);
    else throw new Error(`unknown flag ${flag}`);
  }
  if (!out.support || !out.out) throw new Error("--support and --out are required");
  return out;
}

export function makeScrubber(names) {
  const nameRegexes = names
    .map((n) => n.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}('s)?\\b`, "gi"));
  return (text) => {
    let s = text;
    s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "user@example.com");
    s = s.replace(/\/Users\/[^/\s]+\//g, "~/");
    s = s.replace(/\/home\/[^/\s]+\//g, "~/");
    for (const re of nameRegexes) s = s.replace(re, (_m, poss) => (poss ? "the user's" : "the user"));
    return s;
  };
}

export function taskProject(taskId) {
  return PREFIX_PROJECT[taskId.split("-")[0]] ?? "other";
}

function logEntries(text) {
  const entries = [];
  let current = null;
  for (const line of text.split("\n")) {
    if (/^## \d{4}-\d{2}-\d{2}T/.test(line)) {
      if (current) entries.push(current.trim());
      current = "";
    } else if (current !== null) {
      current += `${line} `;
    }
  }
  if (current) entries.push(current.trim());
  return entries.filter((e) => e.length > 0);
}

function spread(list, k) {
  if (list.length <= k) return list;
  return Array.from({ length: k }, (_, i) => list[Math.floor((i * list.length) / k)]);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const rel = relative(REPO, args.out);
  if (!rel.startsWith("..")) throw new Error(`--out must be outside the repository (${REPO})`);
  const names = args.names ? readFileSync(args.names, "utf8").split("\n") : [];
  const scrub = makeScrubber(names);
  const candidates = [];
  const push = (c) => candidates.push({ cand_id: `${c.kind}-${String(candidates.length).padStart(4, "0")}`, ...c, text: scrub(c.text) });

  const userFile = join(args.support, "user", "data.md");
  if (existsSync(userFile)) {
    for (const line of readFileSync(userFile, "utf8").split("\n")) {
      if (line.startsWith("- ")) push({ kind: "data", scope: "user", target_id: "user", task_id: null, project_id: null, text: line.slice(2) });
    }
  }
  for (const project of readdirSync(join(args.support, "projects"))) {
    const file = join(args.support, "projects", project, "data.md");
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.startsWith("- ")) push({ kind: "data", scope: "project", target_id: project, task_id: null, project_id: project, text: line.slice(2) });
    }
  }
  const tasks = readdirSync(join(args.support, "tasks")).filter((t) => /^[A-Z]+-\d+$/.test(t)).sort();
  for (const task of tasks) {
    const dir = join(args.support, "tasks", task);
    const data = join(dir, "data.md");
    if (existsSync(data)) {
      for (const line of readFileSync(data, "utf8").split("\n")) {
        if (line.startsWith("- ")) push({ kind: "data", scope: "task", target_id: task, task_id: task, project_id: taskProject(task), text: line.slice(2) });
      }
    }
    const log = join(dir, "agent-log.md");
    if (existsSync(log)) {
      for (const entry of spread(logEntries(readFileSync(log, "utf8")), args.logPerTask)) {
        push({ kind: "log", task_id: task, project_id: taskProject(task), text: entry.slice(0, 400) });
      }
    }
  }
  const ledger = join(args.support, "placement-ledger.sqlite");
  if (existsSync(ledger)) {
    const rows = execFileSync("sqlite3", ["-json", ledger, "select task_id, project_id, prompt_excerpt from placements where length(prompt_excerpt) > 20 group by prompt_excerpt order by id"], {
      encoding: "utf8",
    });
    for (const row of JSON.parse(rows || "[]")) {
      push({ kind: "prompt", task_id: row.task_id, project_id: row.project_id ?? (row.task_id ? taskProject(row.task_id) : null), text: row.prompt_excerpt.slice(0, 400) });
    }
  }
  // Size statistics for the "typical" token scenario (R7): bytes only, no content.
  const sizes = { user: [], project: [], task: [] };
  if (existsSync(userFile)) sizes.user.push(Buffer.byteLength(readFileSync(userFile)));
  for (const project of readdirSync(join(args.support, "projects"))) {
    const file = join(args.support, "projects", project, "data.md");
    sizes.project.push({ project, bytes: existsSync(file) ? readFileSync(file).length : 0 });
  }
  for (const task of tasks) {
    const file = join(args.support, "tasks", task, "data.md");
    sizes.task.push({ task, project: taskProject(task), bytes: existsSync(file) ? readFileSync(file).length : 0 });
  }
  mkdirSync(args.out, { recursive: true });
  writeFileSync(join(args.out, "candidates.jsonl"), candidates.map((c) => JSON.stringify(c)).join("\n") + "\n", { mode: 0o600 });
  writeFileSync(join(args.out, "sizes.json"), JSON.stringify(sizes, null, 2), { mode: 0o600 });
  const counts = candidates.reduce((acc, c) => ({ ...acc, [c.kind]: (acc[c.kind] ?? 0) + 1 }), {});
  console.log(JSON.stringify({ out: args.out, counts, tasks: tasks.length }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
