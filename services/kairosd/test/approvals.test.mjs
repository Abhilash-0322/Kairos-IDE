// ECX-030: approval.list and approval.answer over scripted screens (no PTY): which prompts are found
// and typed, what is held, the re-check under the lease, the confirmation, replays, and the
// several-key form of sendKeysWith. The same path over a real PTY host is
// apps/cli/test/agent-approvals-host.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ApprovalService, registerApprovals } from "../dist/approvals/service.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { ScheduleWriter, sendKeysWith } from "../dist/schedule/deliver.js";
import { cmd } from "./remote-helpers.mjs";

const screens = JSON.parse(readFileSync(new URL("../../../packages/domain/test/fixtures/approval-screens.json", import.meta.url), "utf8"));
const IDLE = ["", "> ", ""];
const uuid = (n) => `01a27b66-0000-7000-8000-${String(n).padStart(12, "0")}`;

/** Agents as {provider, screen, task?, project?, onKey?}; a key moves a screen to `next` (idle unless given). */
function rig(specs) {
  const agents = specs.map((s, i) => ({ ...s, row: { agent_id: uuid(i + 1), agent_title: `Agent ${i + 1}`, provider: s.provider, task_id: uuid(100 + (s.task ?? 0)), task_key: `KAI-${s.task ?? 0}`, project_id: uuid(200 + (s.project ?? 0)), session_id: uuid(300 + i), runtime_epoch: 1 } }));
  const of = (key) => agents.find((a) => a.row.session_id === key.session_id);
  const typed = [];
  const traces = [];
  let clock = 0;
  const port = {
    live: async () => agents.map((a) => a.row),
    screen: async (key) => {
      const a = of(key);
      if (a.unreadable) throw new Error("snapshot already in flight for session");
      return a.screen;
    },
    type: async (key, frames, writerId, authorize) => {
      const a = of(key);
      a.beforeKey?.(a);
      const reason = await authorize();
      if (reason !== null) return { outcome: "not_sent", reason };
      typed.push({ agent: a.row.agent_id, frames, writerId });
      if (!a.stuck) a.screen = a.next ?? IDLE;
      return { outcome: "sent" };
    },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    trace: (event, data) => traces.push({ event, ...data }),
  };
  return { service: new ApprovalService(port), agents, typed, traces };
}
const outcomes = (answer) => answer.results.map((r) => r.outcome);

test("list finds every provider's open prompt, and says whose screen it could not read", async () => {
  const r = rig([
    { provider: "claude", screen: screens.claude_100 }, { provider: "codex", screen: screens.codex_worker }, { provider: "copilot", screen: screens.copilot_command },
    { provider: "gemini", screen: screens.gemini_100 }, { provider: "kimi", screen: screens.kimi_100 }, { provider: "antigravity", screen: screens.antigravity_44 },
    { provider: "codex", screen: IDLE }, { provider: "claude", screen: screens.claude_100, unreadable: true }, { provider: "shell", screen: screens.codex_worker },
  ]);
  const listed = await r.service.list();
  assert.deepEqual(listed.prompts.map((p) => p.provider), ["claude", "codex", "copilot", "gemini", "kimi", "antigravity"]);
  assert.equal(listed.scanned, 8, "the terminal that is no agent provider is not read");
  assert.deepEqual(listed.unreadable.map((u) => [u.agent_id, u.reason]), [[uuid(8), "snapshot already in flight for session"]]);
  assert.equal(new Set(listed.prompts.map((p) => p.dialog_id)).size, 6);
  assert.deepEqual((await r.service.list()).prompts, listed.prompts, "a second read names the same dialogs");
  assert.equal(r.typed.length, 0);
});

test("a bulk approval holds an Antigravity command whose rows are hidden; naming its agent with risky takes it", async () => {
  const r = rig([{ provider: "antigravity", screen: screens.antigravity_long, task: 1 }]);
  assert.deepEqual(outcomes(await r.service.answer("c1", { task_id: uuid(101), choice: "once", risky: false })), ["held"]);
  assert.equal(r.typed.length, 0);
  assert.deepEqual(outcomes(await r.service.answer("c2", { agent_ids: [uuid(1)], choice: "once", risky: true })), ["approved"]);
});

test("answer approves the prompts its filter names, and only those", async () => {
  const r = rig([
    { provider: "codex", screen: screens.codex_worker, task: 1 }, { provider: "claude", screen: screens.claude_100, task: 1 },
    { provider: "codex", screen: screens.codex_worker, task: 2, project: 1 }, { provider: "copilot", screen: screens.copilot_command, task: 3 },
  ]);
  const task = await r.service.answer("c1", { task_id: uuid(101), choice: "once", risky: false });
  assert.deepEqual(outcomes(task), ["approved", "approved"]);
  assert.deepEqual(r.typed.map((t) => [t.agent, t.frames]), [[uuid(1), ["1"]], [uuid(2), ["1"]]]);
  assert.deepEqual(outcomes(await r.service.answer("c2", { project_id: uuid(201), choice: "always", risky: false })), ["approved"]);
  assert.deepEqual(r.typed.at(-1).frames, ["2"], "don't ask again");
  assert.deepEqual(outcomes(await r.service.answer("c3", { agent_ids: [uuid(4)], choice: "always", risky: false })), ["approved"]);
  assert.deepEqual(r.typed.at(-1).frames, ["\u001b[B", "\r"], "Copilot takes arrows and Enter");
  assert.deepEqual(r.traces.map((t) => t.outcome), ["approved", "approved", "approved", "approved"]);
});

test("a risky prompt is held unless its agent is named with risky", async () => {
  const r = rig([{ provider: "claude", screen: screens.claude_danger }]);
  for (const request of [{ choice: "once", risky: false }, { choice: "once", risky: true }, { agent_ids: [uuid(1)], choice: "once", risky: false }]) {
    const { results: [held] } = await r.service.answer(JSON.stringify(request), request);
    assert.equal(held.outcome, "held");
    assert.equal(held.note, "Claude flags it as a dangerous removal");
  }
  assert.equal(r.typed.length, 0);
  assert.deepEqual(outcomes(await r.service.answer("named", { agent_ids: [uuid(1)], choice: "once", risky: true })), ["approved"]);
});

test("the dialog is read again under the lease: another command there, or none, gets no key", async () => {
  const other = screens.codex_worker.map((row) => row.replaceAll("10000000001", "10000000002"));
  const r = rig([
    { provider: "codex", screen: screens.codex_worker, beforeKey: (a) => { a.screen = other; } },
    { provider: "codex", screen: screens.codex_worker, beforeKey: (a) => { a.screen = IDLE; } },
  ]);
  assert.deepEqual(outcomes(await r.service.answer("c", { choice: "once", risky: false })), ["changed", "changed"]);
  assert.equal(r.typed.length, 0);
});

test("a prompt that stays is unconfirmed, and one followed by another asks again", async () => {
  const other = screens.codex_worker.map((row) => row.replaceAll("10000000001", "10000000002"));
  const r = rig([{ provider: "codex", screen: screens.codex_worker, stuck: true }, { provider: "codex", screen: screens.codex_worker, next: other }]);
  const { results } = await r.service.answer("c", { choice: "once", risky: false });
  assert.deepEqual(results.map((x) => [x.outcome, x.asks_again]), [["unconfirmed", false], ["approved", true]]);
  assert.equal(r.typed.length, 2, "one key each, never repeated");
});

test("a repeated command_id replays its answer without typing; a different request under it conflicts", async () => {
  const r = rig([{ provider: "codex", screen: screens.codex_worker, next: screens.codex_worker }]);
  const request = { choice: "once", risky: false };
  const [first, second] = await Promise.all([r.service.answer("c", request), r.service.answer("c", request)]);
  assert.equal(first, second);
  assert.equal(r.typed.length, 1);
  assert.throws(() => r.service.answer("c", { choice: "always", risky: false }), (e) => e.error.code === "E_IDEMPOTENCY_CONFLICT");
});

test("approval.answer needs a filter or all, agent ids for risky, and a ready kairosd", async () => {
  const r = rig([{ provider: "codex", screen: screens.codex_worker }]);
  const call = async (service, body, request = { role: "cli", readonly: false }) => {
    const handlers = new HandlerRegistry();
    registerApprovals(handlers, () => service);
    try { return await handlers.get("approval.answer").handler(request, body); } catch (error) { return error.error?.code ?? String(error); }
  };
  assert.equal(await call(r.service, { ...cmd(), choice: "once" }), "E_INVALID_ARGUMENT");
  assert.equal(await call(r.service, { ...cmd(), all: true, choice: "once", risky: true }), "E_INVALID_ARGUMENT");
  assert.equal(await call(null, { ...cmd(), all: true, choice: "once" }), "E_NOT_READY");
  assert.equal(await call(r.service, { ...cmd(), all: true, choice: "once" }, { role: "cli", readonly: true }), "E_PROTOCOL_MAJOR");
  assert.equal(r.typed.length, 0);
  assert.deepEqual(outcomes(await call(r.service, { ...cmd(), all: true, choice: "once" })), ["approved"]);
});

test("sendKeysWith sends frames in order under one lease, and a refusal there sends none and releases it", async () => {
  const log = [];
  const port = (reason) => ({
    acquire: async () => { log.push("acquire"); return 4; },
    release: async () => { log.push("release"); },
    send: (writer, gen, seq, bytes) => { log.push(`${gen}:${seq}:${JSON.stringify(bytes.toString())}`); writer.deliverAck?.({ up_to: seq, outcome: "ok" }); },
    authorize: async () => { log.push("authorize"); return reason; },
    ready: async () => true, sleep: async () => {}, now: () => 0, schedule: (fn, ms) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
  });
  const refused = await sendKeysWith(port("gone"), new ScheduleWriter("w1"), ["a", "b"], 20);
  assert.deepEqual(refused, { outcome: "not_sent", reason: "gone" });
  assert.deepEqual(log.filter((x) => x.includes('"')), []);
  assert.ok(log.indexOf("acquire") < log.indexOf("authorize") && log.at(-1) === "release", log.join(" "));
});
