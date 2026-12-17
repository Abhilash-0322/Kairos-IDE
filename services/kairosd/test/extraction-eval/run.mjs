// KAI-240: scores the data extraction prompt and its guards on example messages, with a real model.
// Not part of the suite: it makes one model call per example and try. It opens no Kairos and writes
// only --out: each answer goes through validateAtom, the same guard kairosd uses, and is then counted.
// An argument it does not know stops it.
//   node run.mjs --examples held-out.json --provider claude|codex [--tries 3] [--jobs 6]
//                [--prompts <prompts.js of another build>] [--only <id,id>] [--out <file.json>]
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { callModel } from "../../dist/core-agents/model-call.js";
import { DEFAULT_EFFORTS, DEFAULT_MODELS } from "../../dist/core-agents/settings.js";

const flag = (name, fallback) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : fallback);
for (const [i, arg] of process.argv.slice(2).entries()) if (i % 2 === 0 && !["--examples", "--provider", "--model", "--tries", "--jobs", "--prompts", "--only", "--out"].includes(arg)) throw new Error(`unknown argument: ${arg}`);
const here = (file) => new URL(file, import.meta.url);
const { EXTRACTION_INSTRUCTIONS, EXTRACTION_SCHEMA, EXTRACTION_SYSTEM_PROMPT, extractionMessage, shortlist, validateAtom } = await import(flag("prompts") === undefined ? here("../../dist/core-agents/prompts.js").href : pathToFileURL(resolve(flag("prompts"))).href);
const only = flag("only")?.split(",");
const examples = JSON.parse(readFileSync(here(flag("examples", "tuning.json")), "utf8")).filter((e) => only === undefined || only.includes(e.id));
const provider = flag("provider", "claude");
const settings = { provider, model: flag("model", DEFAULT_MODELS[provider]), effort: DEFAULT_EFFORTS[provider] };
const tries = Number(flag("tries", "3"));

const projects = [{ id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f700001", name: "Harbor" }, { id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f700002", name: "Recipes" }];
const tasks = [
  { id: "HAR-12", project_id: projects[0].id, title: "Repair the login page", summary: "People cannot sign in after a redirect." },
  { id: "HAR-15", project_id: projects[0].id, title: "Export invoices", summary: "Download invoices as files." },
  { id: "REC-2", project_id: projects[1].id, title: "Weekly menu", summary: "Plan a week of meals." },
];
const name = (atom) => (atom.destination === "user" ? "user" : projects.find((p) => p.id === atom.target_id)?.name ?? atom.target_id);
const fits = (want, atom) => want.scope === atom.destination
  && (want.scope === "user" || name(atom) === (want.target ?? (want.scope === "task" ? "HAR-12" : "Harbor")))
  && want.must.every((m) => new RegExp(m, "i").test(atom.text)) && !(want.not ?? []).some((m) => new RegExp(m, "i").test(atom.text));

async function once(example, n) {
  const catalog = shortlist(example.prompt, projects, tasks, { projectId: projects[0].id, taskId: "HAR-12" });
  const row = { id: example.id, kind: example.kind, try: n, prompt: example.prompt };
  for (let attempt = 1; ; attempt += 1) {
    try {
      const answer = await callModel({ settings, message: extractionMessage(catalog, "HAR-12", example.prompt), schema: EXTRACTION_SCHEMA, systemPrompt: EXTRACTION_SYSTEM_PROMPT }, { env: process.env });
      const checked = (answer.atoms ?? []).map((raw) => validateAtom(raw, catalog, example.prompt)).filter((r) => r !== null);
      const saved = checked.filter((r) => r.inbox === null).map((r) => r.atom);
      const pass = saved.length === example.expect.length && example.expect.every((want) => saved.some((atom) => fits(want, atom)));
      return { ...row, pass, saved: saved.map((a) => `${a.destination} ${name(a)}: ${a.text}`), held: checked.filter((r) => r.inbox !== null).map((r) => `${r.inbox}: ${r.atom.text}`), raw: answer.atoms };
    } catch (error) {
      if (attempt === 4) return { ...row, pass: false, error: String(error.message) };
    }
  }
}

const queue = examples.flatMap((e) => Array.from({ length: tries }, (_, i) => [e, i + 1]));
const rows = [];
await Promise.all(Array.from({ length: Number(flag("jobs", "6")) }, async () => { for (let job; (job = queue.shift()) !== undefined;) rows.push(await once(...job)); }));
rows.sort((a, b) => a.id.localeCompare(b.id) || a.try - b.try);
const score = (list) => `${list.filter((r) => r.pass).length}/${list.length}`;
const kinds = Object.fromEntries([...new Set(examples.map((e) => e.kind))].map((k) => [k, score(rows.filter((r) => r.kind === k))]));
// Names the prompt that really ran, so two runs of the same text cannot pass as old and new.
const summary = { prompt: createHash("sha256").update(EXTRACTION_INSTRUCTIONS).digest("hex").slice(0, 8), ...settings, examples: examples.length, tries, total: score(rows), ...kinds, failed_calls: rows.filter((r) => r.error !== undefined).length };
for (const r of rows.filter((r) => !r.pass)) console.log(`${r.id}.${r.try} ${r.prompt}\n    saved: ${r.saved?.join(" | ") || "nothing"}${r.held?.length ? `\n    held: ${r.held.join(" | ")}` : ""}${r.error ? `\n    error: ${r.error}` : ""}`);
console.log(JSON.stringify(summary));
if (flag("out") !== undefined) writeFileSync(flag("out"), `${JSON.stringify({ summary, rows }, null, 1)}\n`);
