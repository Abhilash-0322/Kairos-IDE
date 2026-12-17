// KAI-128 lane 4: the desktop's schedule.* calls (src/renderer/api/schedule.ts) and New Task's
// Start and Repeat rules (src/renderer/queue/launch-schedule.ts, Focus Queue TaskCreatorView
// launchSchedule). Bodies carry UUIDv7 command IDs and RFC 3339 times; failures are Outcomes.
// Build first: pnpm exec tsc -b apps/desktop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeBridge } from "./fake-bridge.mjs";
import {
  addLaunch, addLaunchBody, cancelBody, cancelSchedule, LIST_PARAMS, listSchedules, RELAY_FRAME_MAX, reportRetimeBody, retimeBody, retimeReportSchedule, retimeSchedule, scheduleErrorText,
} from "../dist/renderer/api/schedule.js";
import {
  launchInput, launchSchedule, localInputValue, parseLocalInput, repeatIntervalMs, scheduleProblem, scheduleTitle, unitLabel,
} from "../dist/renderer/queue/launch-schedule.js";
import { profilePlan } from "../dist/renderer/launch-options.js";
import { demoSchedules } from "../dist/renderer/mobile/demo-data.js";

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SID = "0190a000-0000-7000-8000-0000000005a1";
const RSID = "0190a000-0000-7000-8000-000000000001";

test("schedule.list asks for at most 60 schedules, 80 runs, and 300-character prompts (relay's 256 KiB frame cap)", async () => {
  const bridge = new FakeBridge();
  bridge.on("schedule.list", () => ({ schedules: [], runs: [], now: "2026-12-04T03:00:00.000Z", truncated: true }));
  const out = await listSchedules(bridge);
  assert.deepEqual(bridge.callsOf("schedule.list")[0].body, { limit: 60, runs_limit: 80, prompt_chars: 300 });
  assert.equal(out.ok, true);
  assert.equal(out.value.truncated, true);
  // The worst answer under those bounds, every string at its schema maximum, fits the relay's frame.
  const { schedules: [s] } = demoSchedules(NOW);
  const fullSchedule = {
    ...s, title: "t".repeat(120), task_title: "y".repeat(200), task_key: "K".repeat(64), outcome_detail: "z".repeat(500), prompt: "p".repeat(LIST_PARAMS.prompt_chars), prompt_truncated: true,
    provider: "p".repeat(64), provider_options: { argv: ["--model", "claude-opus-5-5", "--effort", "high"], permissions: "bypass" }, expires_at: s.fire_at,
    target: { agent_id: s.id, agent_title: "a".repeat(80), session_id: s.id, runtime_epoch: 99, provider_session_id: "s".repeat(200), workspace_path: `/Users/someone/${"w".repeat(120)}` },
  };
  const fullRun = { ...demoSchedules(NOW).runs[1], title: "t".repeat(120), detail: "d".repeat(500), task_key: "K".repeat(64) };
  const worst = JSON.stringify({ id: 1, ok: true, body: { schedules: Array(LIST_PARAMS.limit).fill(fullSchedule), runs: Array(LIST_PARAMS.runs_limit).fill(fullRun), now: s.fire_at, truncated: true } });
  assert.ok(Buffer.byteLength(worst) < RELAY_FRAME_MAX * 0.95, `worst frame ${Buffer.byteLength(worst)} bytes`);
});

test("retime and cancel send the schedule id, a fresh UUIDv7 command_id, and an RFC 3339 UTC fire_at", async () => {
  const bridge = new FakeBridge();
  bridge.on("schedule.retime", (body) => ({ schedule: { id: body.schedule_id, fire_at: body.fire_at }, receipt: {} }));
  bridge.on("schedule.cancel", (body) => ({ schedule: { id: body.schedule_id }, receipt: {} }));
  const at = Date.UTC(2026, 11, 4, 7, 30);
  const retimed = await retimeSchedule(bridge, SID, at);
  assert.equal(retimed.ok, true);
  const rt = bridge.callsOf("schedule.retime")[0].body;
  assert.match(rt.command_id, UUIDV7);
  assert.deepEqual({ ...rt, command_id: "x" }, { command_id: "x", schedule_id: SID, fire_at: "2026-12-04T07:30:00.000Z" });
  await cancelSchedule(bridge, SID);
  const cn = bridge.callsOf("schedule.cancel")[0].body;
  assert.match(cn.command_id, UUIDV7);
  assert.notEqual(cn.command_id, rt.command_id);
  assert.deepEqual({ ...cn, command_id: "x" }, { command_id: "x", schedule_id: SID });
  assert.deepEqual(retimeBody("c", SID, at), { command_id: "c", schedule_id: SID, fire_at: "2026-12-04T07:30:00.000Z" });
  assert.deepEqual(cancelBody("c", SID), { command_id: "c", schedule_id: SID });
});

test("a dragged report clip sends report.schedule_set with id, kind, cadence, at_minute, and the weekday only when weekly; never enabled", async () => {
  const daily = { id: RSID, kind: "user", cadence: "daily", at_minute: 480, weekday: null, enabled: true };
  assert.deepEqual(reportRetimeBody("c", daily, 150, 3), { command_id: "c", schedule: { id: RSID, kind: "user", cadence: "daily", at_minute: 150 } });
  const weekly = { ...daily, kind: "latency", cadence: "weekly", weekday: 1 };
  assert.deepEqual(reportRetimeBody("c", weekly, 1_380, 5), { command_id: "c", schedule: { id: RSID, kind: "latency", cadence: "weekly", at_minute: 1_380, weekday: 5 } });
  assert.deepEqual(reportRetimeBody("c", weekly, 60, null).schedule.weekday, 1, "a weekly drag that keeps the day keeps the stored weekday");
  const bridge = new FakeBridge();
  bridge.on("report.schedule_set", (body) => ({ schedule: { ...weekly, ...body.schedule } }));
  const out = await retimeReportSchedule(bridge, weekly, 60, 2);
  assert.equal(out.ok, true);
  const sent = bridge.callsOf("report.schedule_set")[0].body;
  assert.match(sent.command_id, UUIDV7);
  assert.equal("enabled" in sent.schedule, false, "kairosd keeps enabled");
});

test("failures are Outcomes with kairosd's code; an older kairosd reads as unsupported", async () => {
  const bridge = new FakeBridge(); // no handler: E_UNKNOWN_TYPE, as kairosd answers an unregistered type
  const out = await listSchedules(bridge);
  assert.equal(out.ok, false);
  assert.equal(out.code, "E_UNKNOWN_TYPE");
  assert.match(out.error, /no schedules/);
  bridge.on("schedule.cancel", () => Object.assign(new Error("schedule is claimed"), { code: "E_CONFLICT" }));
  const cancelled = await cancelSchedule(bridge, SID);
  assert.deepEqual(cancelled, { ok: false, code: "E_CONFLICT", error: "The schedule already ran or changed: schedule is claimed" });
  assert.match(scheduleErrorText(Object.assign(new Error("x"), { code: "E_ACCESS_LEVEL" })), /cannot change schedules/);
});

// ---- New Task's Start and Repeat (Focus Queue TaskCreatorView.launchSchedule) ----------------

const NOW = Date.UTC(2026, 11, 4, 3, 0);
const HOUR = 3_600_000;

test("FQ's launchSchedule: now launches at once; a future start is a one-shot; Repeat anchors at the start, or one interval out from now", () => {
  assert.equal(launchSchedule(NOW, NOW, null), null, "now: launch at once");
  assert.equal(launchSchedule(NOW - 30_000, NOW, null), null, "the minute-floored default is in the past: launch at once");
  assert.deepEqual(launchSchedule(NOW + 2 * HOUR, NOW, null), { fireAtMs: NOW + 2 * HOUR, repeatEveryMs: null }, "future: one-shot");
  assert.deepEqual(launchSchedule(NOW, NOW, { amount: 6, unit: "hours" }), { fireAtMs: NOW + 6 * HOUR, repeatEveryMs: 6 * HOUR }, "repeat from now: first fire one interval out");
  assert.deepEqual(launchSchedule(NOW + 2 * HOUR, NOW, { amount: 1, unit: "days" }), { fireAtMs: NOW + 2 * HOUR, repeatEveryMs: 24 * HOUR }, "repeat from the future: first fire at the start");
  assert.equal(repeatIntervalMs(0, "minutes"), 60_000, "max(1, amount), as LaunchScheduleMath");
  assert.equal(unitLabel("hours", 1), "hour");
  assert.equal(unitLabel("days", 2), "days");
});

test("schedule limits: at most every 31 days; prompts up to 20,000 characters", () => {
  assert.equal(scheduleProblem({ fireAtMs: NOW, repeatEveryMs: 31 * 24 * HOUR }, "go"), null);
  assert.match(scheduleProblem({ fireAtMs: NOW, repeatEveryMs: 32 * 24 * HOUR }, "go"), /31 days/);
  assert.match(scheduleProblem({ fireAtMs: NOW, repeatEveryMs: null }, "x".repeat(20_001)), /20,000/);
  assert.equal(scheduleTitle("  "), "Agent launch");
  assert.equal(scheduleTitle("x".repeat(200)).length, 120);
});

test("schedule.add's launch body: the task, its title, the prompt, the fire time, and the plan's provider options without the prompt", async () => {
  const choices = { model: "", effort: "", includePrompt: true, permissions: "bypass" };
  // The sheet builds the plan with no prompt (the prompt never rides in provider_options).
  const plan = profilePlan("claude", choices, "");
  assert.equal(plan.ok, true);
  const input = launchInput("0190a000-0000-7000-8000-000000000101", "Workspace cleanup", "  Continue KAI-088\n", { fireAtMs: NOW + HOUR, repeatEveryMs: 24 * HOUR }, plan);
  assert.deepEqual(input, {
    task_id: "0190a000-0000-7000-8000-000000000101", title: "Workspace cleanup", prompt: "Continue KAI-088",
    // KAI-184: a blank model schedules the concrete start model, never the CLI default.
    fire_at: "2026-12-04T04:00:00.000Z", repeat_every_ms: 86_400_000, provider: "claude", provider_options: { argv: ["--model", "claude-opus-5-5", "--effort", "medium"], permissions: "bypass" },
  });
  // Even a plan built with the prompt loses start_args here; Kimi's empty plan has no firstPrompt to carry.
  const withPrompt = launchInput("t", "T", "go", { fireAtMs: NOW + HOUR, repeatEveryMs: null }, profilePlan("codex", choices, "go"));
  assert.equal("start_args" in withPrompt.provider_options, false);
  const kimi = profilePlan("kimi", { ...choices, effort: "" }, "");
  assert.equal(kimi.firstPrompt, undefined);
  assert.deepEqual(addLaunchBody("c", input), { command_id: "c", schedule: { action: "launch", ...input } });
  const bridge = new FakeBridge();
  bridge.on("schedule.add", (body) => ({ schedule: { id: SID, ...body.schedule }, receipt: {} }));
  const out = await addLaunch(bridge, input);
  assert.equal(out.ok, true);
  const sent = bridge.callsOf("schedule.add")[0].body;
  assert.match(sent.command_id, UUIDV7);
  assert.equal(sent.schedule.action, "launch");
  assert.equal("binary" in sent.schedule.provider_options, false);
});

test("the Start field round-trips local datetime-local values", () => {
  const at = new Date(2026, 11, 4, 2, 5).getTime();
  assert.equal(localInputValue(at), "2026-12-04T02:05");
  assert.equal(parseLocalInput("2026-12-04T02:05"), at);
  assert.equal(parseLocalInput(""), null);
  assert.equal(parseLocalInput("tomorrow"), null);
});
