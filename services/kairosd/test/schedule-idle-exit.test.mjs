// KAI-156 lane E: a scheduled launch may carry provider_options.idle_exit_minutes (kairos schedule add
// --exit-when-idle N). The schedule service checks it at add time, as session.create does, and the
// fired session.create carries it, so the scheduled agent's session ends once it sits idle.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uuidv7 } from "@kairos/storage";
import { openIdentityStore, seed } from "./identity-helpers.mjs";
import { createScheduleService } from "../dist/schedule/service.js";
import { SCHEDULE_HANDLER_MODULE } from "../dist/schedule/store.js";

const T0 = Math.floor(Date.now() / 60_000) * 60_000;
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();

test("schedule add checks idle_exit_minutes now and the fired launch carries it", async (t) => {
  const store = await openIdentityStore({ modules: [SCHEDULE_HANDLER_MODULE] });
  let clock = T0;
  const launches = [];
  const service = createScheduleService({
    storage: store.storage, now: () => clock, timers: false, trace: () => {}, timeZone: "America/New_York", commandLogDir: null,
    createSession: async (body) => { launches.push(body); return { agent_id: uuidv7(), session_id: uuidv7(), created: true }; },
    recordPrompt: async () => {}, deliver: async () => ({ outcome: "sent" }),
  });
  t.after(async () => { await service.close(); await store.close(); });
  const { task } = await seed(store);
  const add = (provider_options) => service.add({ command_id: uuidv7(clock), schedule: { action: "launch", task_id: task.task_id, title: "PR bot", prompt: "Review PRs.", fire_at: iso(T0 + HOUR), provider: "codex", provider_options } }, "cli");
  for (const bad of [-1, 1.5, 1441, "10", null]) {
    await assert.rejects(add({ argv: [], idle_exit_minutes: bad }), (error) => {
      assert.equal(error?.error?.code, "E_INVALID_ARGUMENT");
      assert.match(error.error.message, /idle_exit_minutes must be a whole number of minutes from 0/);
      assert.equal(error.error.details?.field, "provider_options.idle_exit_minutes");
      return true;
    }, JSON.stringify(bad));
  }
  const s = (await add({ argv: [], idle_exit_minutes: 0 })).schedule;
  assert.equal(s.provider_options.idle_exit_minutes, 0);
  clock = T0 + HOUR;
  assert.equal(await service.runDue(), 1);
  assert.equal(launches[0].provider_options.idle_exit_minutes, 0);
});

test("KAI-156 lane H: schedule add answers which launch options will not apply, and still schedules", async (t) => {
  const store = await openIdentityStore({ modules: [SCHEDULE_HANDLER_MODULE] });
  const asked = [];
  let warnings = ["--permissions bypass will not apply: test."];
  const service = createScheduleService({
    storage: store.storage, now: () => T0, timers: false, trace: () => {}, timeZone: "America/New_York", commandLogDir: null,
    createSession: async () => ({}), recordPrompt: async () => {}, deliver: async () => ({ outcome: "sent" }),
    optionWarnings: async (provider, options) => { asked.push([provider, options]); return warnings; },
  });
  t.after(async () => { await service.close(); await store.close(); });
  const { task } = await seed(store);
  const body = { command_id: uuidv7(T0), schedule: { action: "launch", task_id: task.task_id, title: "PR bot", prompt: "Review PRs.", fire_at: iso(T0 + HOUR), provider: "codex", provider_options: { argv: [], permissions: "bypass" } } };
  const first = await service.add(body, "cli");
  assert.equal(first.schedule.state, "pending");
  assert.deepEqual(first.warnings, warnings);
  assert.deepEqual(asked, [["codex", { argv: [], permissions: "bypass" }]]);
  const replay = await service.add(body, "cli");
  assert.equal(replay.receipt.replayed, true);
  assert.deepEqual(replay.warnings, warnings, "a retried add still says it");
  warnings = [];
  const quiet = await service.add({ ...body, command_id: uuidv7(T0 + 1) }, "cli");
  assert.equal("warnings" in quiet, false);
});
