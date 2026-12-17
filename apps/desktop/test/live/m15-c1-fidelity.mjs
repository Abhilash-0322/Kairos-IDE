// M15-C1 live driver: attach is faithful in real xterm. For each session
// (vim, less, htop, a replay of the recorded Codex stream) it opens the agent's
// view in the probe dev app several times; after each attach it captures the
// live xterm's visible grid and, at the same applied seq, the host model's
// grid (a separate KSP attach's snapshot installed into a headless xterm), and
// compares them cell by cell (probe-grid.ts, the comparator's cell fields).
// Then vim must still answer keyboard input and an SGR 1006 mouse click.
//
//   KAIROS_SUPPORT=<throwaway support> node apps/desktop/test/live/m15-c1-fidelity.mjs \
//     --sessions <json [{label, agent (full agent_id), session_id}]> --vim-row R --vim-col C --out <json>
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ksp } from "@kairos/ksp";
import { createClientBinding } from "@kairos/terminal-state/client-binding";
import { createEngineTerminal } from "@kairos/terminal-state/testing";
import { captureGrid, compareGrids } from "../../dist/renderer/probe-grid.js";

const { values } = parseArgs({ options: { sessions: { type: "string" }, trials: { type: "string", default: "5" }, out: { type: "string" }, "vim-row": { type: "string", default: "2" }, "vim-col": { type: "string", default: "10" } } });
const support = process.env.KAIROS_SUPPORT;
if (!values.sessions || !values.out || !support) { console.error("usage: KAIROS_SUPPORT=<support> m15-c1-fidelity.mjs --sessions <json> --out <json>"); process.exit(2); }
const sessions = JSON.parse(values.sessions);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => process.stderr.write(`m15-c1: ${line}\n`);

async function probe(command) {
  const res = await fetch("http://localhost:5173/__kairos_probe", { method: "POST", body: JSON.stringify(command) });
  const body = await res.json();
  if (!res.ok) throw new Error(`probe ${command.op}: ${JSON.stringify(body)}`);
  return body;
}
async function until(what, check, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

/** The model's visible grid now: a fresh terminal.stream attach's snapshot, installed into a headless xterm. */
async function modelGrid(sessionId) {
  const token = readFileSync(join(support, "run", "ksp.token"), "utf8").trim();
  const chunks = new Map();
  const client = await ksp.KspClient.connect(join(support, "run", "ksp.sock"), {
    timeoutMs: 10_000,
    onEvent: () => {},
    onBinary: (frame) => { if (frame.binType === ksp.BIN.snapshot_chunk) chunks.set(frame.position, new Uint8Array(frame.payload)); },
  });
  try {
    const hello = await client.hello({ token, role: "desktop", capabilities: ["terminal.stream"], client: { name: "kai-056-m15-c1", version: "0" } });
    if (!hello.ok) throw new Error(`hello: ${hello.error.code}`);
    const attach = await client.request("session.attach", { session_id: sessionId, runtime_epoch: 1, after_seq: null, view_id: randomUUID() });
    if (!attach.ok) throw new Error(`attach: ${attach.error.code}`);
    const meta = attach.body.snapshot;
    if (attach.body.mode !== "snapshot" || meta == null) throw new Error(`attach mode ${attach.body.mode}: the host has no model`);
    await until("snapshot chunks", () => chunks.size >= meta.chunks, 10_000);
    const payload = new Uint8Array(meta.bytes);
    let at = 0;
    for (let i = 0; i < meta.chunks; i += 1) { payload.set(chunks.get(i), at); at += chunks.get(i).length; }
    const term = createEngineTerminal({ cols: meta.cols, rows: meta.rows, scrollback: 10_000 });
    await createClientBinding(term).install({ meta, payload }, { cols: meta.cols, rows: meta.rows });
    return { seq: meta.seq, grid: captureGrid(term) };
  } finally { client.close(); }
}

async function openView(agent) {
  await probe({ op: "click", selector: "button[data-command=close-view]" });
  await sleep(200);
  const clicked = await probe({ op: "click", selector: `.agent-row[data-agent-id="${agent}"]` });
  if (!clicked.clicked) throw new Error(`agent row ${agent} not found`);
  await until("terminal ready", async () => (await probe({ op: "terminal" })).ready === true);
}

/** App and model grids at one seq; the session may still be drawing, so retry until both settle on the same seq. */
async function comparedAtSameSeq(sessionId) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const first = await probe({ op: "grid" });
    await sleep(600);
    const app = await probe({ op: "grid" });
    if (app.appliedSeq !== first.appliedSeq) continue;
    const model = await modelGrid(sessionId);
    if (model.seq !== app.appliedSeq) { await sleep(400); continue; }
    return { seq: model.seq, attempt, mismatches: compareGrids(model.grid, app.grid), dims: `${app.grid.cols}x${app.grid.rows}`, buffer: app.grid.buffer, nonblank: app.grid.lines.flat().filter((c) => c.chars.trim() !== "").length };
  }
  return { seq: null, attempt: 8, mismatches: ["no common seq between app and model after 8 attempts"] };
}

const result = { started_at: new Date().toISOString(), attaches: [], vim_input: null };
for (const s of sessions) {
  for (let i = 0; i < Number(values.trials); i += 1) {
    await openView(s.agent);
    const compared = await comparedAtSameSeq(s.session_id);
    result.attaches.push({ label: s.label, trial: i + 1, ...compared, mismatches: compared.mismatches.slice(0, 20), mismatch_count: compared.mismatches.length });
    log(`${s.label} #${i + 1}: seq ${compared.seq} ${compared.dims ?? ""} ${compared.buffer ?? ""} cells=${compared.nonblank ?? "-"} mismatches=${compared.mismatches.length}`);
  }
}

// vim answers keyboard and SGR 1006 mouse input after an attach.
const vim = sessions.find((s) => s.label === "vim");
if (vim !== undefined) {
  await openView(vim.agent);
  await until("lease", async () => (await probe({ op: "terminal" })).leaseHeld === true);
  const row = Number(values["vim-row"]); const col = Number(values["vim-col"]);
  await probe({ op: "mouse", col, row });
  await sleep(500);
  const afterClick = (await modelGrid(vim.session_id)).grid.cursor;
  await probe({ op: "keys", text: "iX" });
  await probe({ op: "keys", text: "\u001b" });
  await sleep(800);
  const model = await modelGrid(vim.session_id);
  const cell = model.grid.lines[row]?.[col]?.chars;
  result.vim_input = { clicked: [col, row], cursor_after_click: afterClick, mouse_moved_cursor: afterClick[0] === col && afterClick[1] === row, inserted_at_click: cell === "X", cell_after_insert: cell };
  log(`vim input ${JSON.stringify(result.vim_input)}`);
}

result.finished_at = new Date().toISOString();
result.faithful = result.attaches.filter((a) => a.mismatch_count === 0).length;
result.total = result.attaches.length;
result.pass = result.faithful === result.total && result.vim_input?.mouse_moved_cursor === true && result.vim_input?.inserted_at_click === true;
writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ pass: result.pass, faithful: `${result.faithful}/${result.total}`, vim_input: result.vim_input }));
process.exit(result.pass ? 0 : 1);
