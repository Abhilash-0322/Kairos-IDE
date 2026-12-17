// KAI-127 lane 5: Settings › General › Reports against a fake bridge (src/renderer/settings/
// reports-model.ts). Schedules and the run list load once; after that every request follows a
// report event; mutations carry UUIDv7 command IDs; failures become inline text, never throws.
// Build first: pnpm exec tsc -b apps/desktop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FakeBridge } from "./fake-bridge.mjs";
import { NOT_READY_RETRY_MS, ReportsModel, reportsModelFor } from "../dist/renderer/settings/reports-model.js";
import { ReportsSettings } from "../dist/renderer/settings/sections/ReportsSettings.js";

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

const run = (overrides = {}) => ({
  id: "0190a000-0000-7000-8000-0000000000a1", kind: "user", scope: { type: "all", id: null },
  period: { from: "2026-12-03T05:00:00.000Z", to: "2026-12-04T05:00:00.000Z" }, params: {}, trigger: "on_demand", schedule_id: null,
  phase: "completed", message: "completed", error: null, started_at: "2026-12-04T14:30:00.000Z", updated_at: "2026-12-04T14:31:00.000Z",
  finished_at: "2026-12-04T14:31:00.000Z", artifact: { path: "/s/reports/2026-12-04/a1.md", sha256: "a".repeat(64), bytes: 10, data_sha256: null }, unread: true,
  ...overrides,
});

const schedule = (overrides = {}) => ({
  id: "0190a000-0000-7000-8000-000000000001", kind: "user", scope: { type: "all", id: null }, params: {},
  cadence: "daily", at_minute: 480, weekday: null, enabled: true, last_run_at: null, next_run_at: "2026-12-05T13:00:00.000Z", ...overrides,
});

function fixture({ runs = [], schedules = [] } = {}) {
  const bridge = new FakeBridge();
  const store = { runs: [...runs], schedules: [...schedules] };
  bridge.on("report.schedules", () => ({ schedules: store.schedules }));
  bridge.on("report.list", () => ({ reports: store.runs, unread: store.runs.filter((r) => r.unread).length }));
  bridge.on("report.get", (body) => {
    const found = store.runs.find((r) => r.id === body.report_id);
    if (found === undefined) return Object.assign(new Error("no report"), { code: "E_NOT_FOUND" });
    return body.content === true ? { report: found, markdown: "# Activity\n\nTwo tasks.", data: {} } : { report: found };
  });
  const delays = [];
  const model = new ReportsModel(bridge, { now: () => new Date(2026, 11, 4, 10, 0), delay: async (ms) => { delays.push(ms); } });
  return { bridge, store, model, delays };
}

test("the first mount reads schedules and the run list once, then sends nothing without an event", async () => {
  const { bridge, model } = fixture({ runs: [run()], schedules: [schedule()] });
  model.attach();
  await settle();
  assert.deepEqual(bridge.calls.map((c) => c.type), ["report.schedules", "report.list"]);
  assert.deepEqual(bridge.callsOf("report.list")[0].body, { limit: 20 }, "FQ's 20, well under the relay's 256 KiB frame cap");
  assert.equal(model.current.schedules.length, 1);
  assert.equal(model.current.history.unread, 1);
  bridge.event("load-1", "task.updated", { type: "task.updated", payload: { task_id: "t1" } });
  await settle();
  assert.equal(bridge.calls.length, 2, "an unrelated event sends no report request");
  model.dispose();
});

test("Settings opened mid-run follows the running run", async () => {
  const going = run({ id: "0190a000-0000-7000-8000-0000000000b2", phase: "running", message: "reading activity", unread: false, finished_at: null, artifact: null });
  const { model } = fixture({ runs: [run(), going] });
  model.attach();
  await settle();
  assert.equal(model.current.active.id, going.id);
  model.dispose();
});

test("Run report: generate, follow report.updated through report.get, then the outcome line", async () => {
  const { bridge, store, model } = fixture();
  const started = run({ id: "0190a000-0000-7000-8000-0000000000c3", kind: "token_usage", phase: "running", message: "queued", unread: false, finished_at: null, artifact: null });
  bridge.on("report.generate", () => { store.runs.push(started); return { report: started, existing: false, receipt: {} }; });
  model.attach();
  await settle();
  await model.run({ kind: "token_usage", period: "7d", params: { x_tokens: 900 } });
  const [generate] = bridge.callsOf("report.generate");
  assert.match(generate.body.command_id, UUIDV7);
  assert.deepEqual(generate.body.scope, { type: "all" });
  assert.deepEqual(generate.body.params, { x_tokens: 900 });
  assert.equal(generate.body.period.from, new Date(2026, 10, 28).getTime());
  assert.equal(model.current.active.id, started.id);

  store.runs[0] = { ...started, message: "reading usage" };
  bridge.event("load-1", "report.updated", { type: "report.updated", payload: { report_id: started.id, kind: "token_usage", phase: "running", unread: false } });
  await settle();
  assert.equal(model.current.active.message, "reading usage");

  store.runs[0] = { ...started, phase: "completed", message: "completed", unread: true, finished_at: "2026-12-04T15:00:00.000Z", artifact: run().artifact };
  bridge.event("load-1", "report.updated", { type: "report.updated", payload: { report_id: started.id, kind: "token_usage", phase: "completed", unread: true } });
  await settle();
  assert.equal(model.current.active, null);
  assert.equal(model.current.outcome.failed, false);
  assert.match(model.current.outcome.text, /^Token usage report finished/);
  assert.equal(model.current.history.reports[0].phase, "completed");
  model.dispose();
});

test("Cancel ends the run with the warning tone", async () => {
  const going = run({ id: "0190a000-0000-7000-8000-0000000000d4", phase: "running", message: "scanning transcripts", unread: false, finished_at: null, artifact: null });
  const { bridge, model } = fixture({ runs: [going] });
  bridge.on("report.cancel", (body) => ({ report: { ...going, phase: "interrupted", message: "cancelled" }, cancelled: true, receipt: {}, echo: body }));
  model.attach();
  await settle();
  await model.cancel();
  const [cancel] = bridge.callsOf("report.cancel");
  assert.equal(cancel.body.report_id, going.id);
  assert.match(cancel.body.command_id, UUIDV7);
  assert.deepEqual(model.current.outcome, { text: "Activity report cancelled.", failed: true });
  model.dispose();
});

test("failures show inline and never throw", async () => {
  const { bridge, model } = fixture();
  bridge.on("report.generate", () => Object.assign(new Error("period may cover at most 366 days"), { code: "E_INVALID_ARGUMENT" }));
  bridge.on("report.schedule_set", () => Object.assign(new Error("schedule.at_minute must be an integer from 0 to 1439"), { code: "E_INVALID_ARGUMENT" }));
  bridge.handlers.delete("report.schedules");
  model.attach();
  await settle();
  assert.match(model.current.schedulesError, /no reports/);
  await model.run({ kind: "user", period: "today", params: {} });
  assert.equal(model.current.runError, "kairosd refused the request: period may cover at most 366 days");
  assert.equal(model.current.starting, false);
  await model.setEnabled("user", null, true);
  assert.match(model.current.scheduleErrors.user, /at_minute/);
  assert.deepEqual(model.current.saving, []);
  model.dispose();
});

test("schedule switch: on creates an all-scope daily 08:00 schedule; time changes keep enabled; off keeps the time", async () => {
  const { bridge, store, model } = fixture();
  bridge.on("report.schedule_set", (body) => {
    const id = body.schedule.id ?? "0190a000-0000-7000-8000-0000000000e5";
    const prior = store.schedules.find((s) => s.id === id) ?? {};
    const saved = schedule({ ...prior, ...body.schedule, id, weekday: body.schedule.weekday ?? null });
    store.schedules = [...store.schedules.filter((s) => s.id !== id), saved];
    return { schedule: saved, receipt: {} };
  });
  bridge.on("report.schedule_delete", () => ({ receipt: {} }));
  model.attach();
  await settle();

  await model.setEnabled("latency", null, true, "weekly");
  const [create] = bridge.callsOf("report.schedule_set");
  assert.match(create.body.command_id, UUIDV7);
  assert.deepEqual(create.body.schedule, { scope: { type: "all" }, kind: "latency", cadence: "weekly", at_minute: 480, weekday: 1, enabled: true });
  const created = model.current.schedules.find((s) => s.kind === "latency");
  assert.equal(created.enabled, true);

  await model.reschedule("latency", created, { at_minute: 9 * 60 + 30 });
  const reschedule = bridge.callsOf("report.schedule_set")[1].body.schedule;
  assert.deepEqual(reschedule, { id: created.id, kind: "latency", cadence: "weekly", at_minute: 570, weekday: 1 });
  assert.equal("enabled" in reschedule, false, "kairosd keeps enabled when it is omitted");

  await model.reschedule("latency", model.current.schedules[0], { cadence: "daily" });
  assert.equal("weekday" in bridge.callsOf("report.schedule_set")[2].body.schedule, false);

  await model.setEnabled("latency", model.current.schedules[0], false);
  assert.deepEqual(bridge.callsOf("report.schedule_set")[3].body.schedule, { id: created.id, kind: "latency", cadence: "daily", at_minute: 570, enabled: false });

  await model.setEnabled("user", null, false);
  assert.equal(bridge.callsOf("report.schedule_set").length, 4, "off with no schedule writes nothing");

  await model.removeSchedule("latency", created.id);
  const [remove] = bridge.callsOf("report.schedule_delete");
  assert.equal(remove.body.schedule_id, created.id);
  assert.match(remove.body.command_id, UUIDV7);
  assert.equal(model.current.schedules.length, 0);

  bridge.event("load-1", "report.schedule_updated", { type: "report.schedule_updated", payload: {} });
  await settle();
  assert.equal(bridge.callsOf("report.schedules").length, 2, "a schedule event rereads schedules");
  model.dispose();
});

test("opening a report reads its Markdown and marks it read", async () => {
  const report = run();
  const { bridge, model } = fixture({ runs: [report, run({ id: "0190a000-0000-7000-8000-0000000000f6", unread: false })] });
  bridge.on("report.mark_read", (body) => ({ report: { ...report, unread: false }, receipt: {}, echo: body }));
  model.attach();
  await settle();
  assert.equal(model.current.history.unread, 1);
  await model.open(report);
  await settle();
  const [get] = bridge.callsOf("report.get");
  assert.deepEqual(get.body, { report_id: report.id, content: true });
  const [mark] = bridge.callsOf("report.mark_read");
  assert.equal(mark.body.report_id, report.id);
  assert.match(mark.body.command_id, UUIDV7);
  assert.equal(model.current.opened.markdown, "# Activity\n\nTwo tasks.");
  assert.equal(model.current.history.unread, 0);
  assert.equal(model.current.history.reports[0].unread, false);

  await model.open(model.current.history.reports[1]);
  await settle();
  assert.equal(bridge.callsOf("report.mark_read").length, 1, "a read report is not marked again");
  model.close();
  assert.equal(model.current.opened, null);
  model.dispose();
});

test("an artifact kairosd will not serve leaves its path and the error", async () => {
  const report = run({ unread: false });
  const { bridge, model } = fixture({ runs: [report] });
  bridge.on("report.get", () => Object.assign(new Error("the report's artifact no longer matches its recorded hash"), { code: "E_STORAGE" }));
  model.attach();
  await settle();
  await model.open(report);
  assert.equal(model.current.opened.markdown, null);
  assert.match(model.current.opened.error, /changed after it was written/);
  assert.equal(model.current.opened.report.artifact.path, "/s/reports/2026-12-04/a1.md");
  model.dispose();
});

test("the cards render one schedule switch per kind and the Run report button", () => {
  const bridge = new FakeBridge();
  const html = renderToStaticMarkup(createElement(ReportsSettings, { ctx: { bridge } }));
  for (const title of ["Scheduled reports", "Run a report", "Activity report", "Token usage report", "Performance report", "Latency report", "Past reports and logs"]) {
    assert.ok(html.includes(title), title);
  }
  assert.equal((html.match(/role="switch"/g) ?? []).length, 4);
  assert.ok(html.includes("↻ Run report"));
  assert.equal(bridge.calls.length, 0, "rendering alone sends nothing; reads start in an effect");
});

// ---- KAI-127 lane 5 review fixes ---------------------------------------------------------

const running = (overrides = {}) => run({ id: "0190a000-0000-7000-8000-0000000000c7", kind: "token_usage", phase: "running", message: "reading usage", unread: false, finished_at: null, artifact: null, ...overrides });
const updated = (bridge, report) => bridge.event("load-1", "report.updated", { type: "report.updated", payload: { report_id: report.id, kind: report.kind, phase: report.phase, unread: report.unread } });

test("review 1: the outcome survives leaving Settings; one model per bridge, stale parts reread on the next mount", async () => {
  const bridge = new FakeBridge();
  const store = { runs: [] };
  const going = running();
  bridge.on("report.schedules", () => ({ schedules: [] }));
  bridge.on("report.list", () => ({ reports: store.runs, unread: 0 }));
  bridge.on("report.get", (body) => ({ report: store.runs.find((r) => r.id === body.report_id) }));
  bridge.on("report.generate", () => { store.runs = [going]; return { report: going, existing: false, receipt: {} }; });
  const model = reportsModelFor(bridge);
  assert.equal(reportsModelFor(bridge), model, "the same model for the app's life");
  const detach = model.attach();
  await settle();
  await model.run({ kind: "token_usage", period: "today", params: {} });
  await settle();
  detach();
  const listsBefore = bridge.callsOf("report.list").length;
  const schedulesBefore = bridge.callsOf("report.schedules").length;

  store.runs = [{ ...going, phase: "completed", message: "completed", unread: true, finished_at: "2026-12-04T15:00:00.000Z", artifact: run().artifact }];
  updated(bridge, store.runs[0]);
  await settle();
  assert.match(model.current.outcome.text, /^Token usage report finished/, "the followed run is still followed while unmounted");
  assert.equal(bridge.callsOf("report.list").length, listsBefore, "no list reread while no card shows it");
  assert.equal(bridge.callsOf("report.schedules").length, schedulesBefore);

  const html = renderToStaticMarkup(createElement(ReportsSettings, { ctx: { bridge } }));
  assert.ok(html.includes("Token usage report finished"), "a remounted card shows the outcome");
  const again = model.attach();
  await settle();
  assert.equal(bridge.callsOf("report.list").length, listsBefore + 1, "the stale list rereads on the next mount");
  assert.equal(bridge.callsOf("report.schedules").length, schedulesBefore + 1);
  again();
  model.dispose();
});

test("review 2: a new app load (reload or reconnect) rereads the followed run, the list, and schedules", async () => {
  const going = running();
  const { bridge, store, model } = fixture({ runs: [going] });
  let listener = null;
  const loads = { subscribe(fn) { listener = fn; fn({ loadId: "load-a" }); return () => { listener = null; }; } };
  model.attach(loads);
  await settle();
  assert.equal(model.current.active.id, going.id);
  const count = (type) => bridge.callsOf(type).length;
  const before = { get: count("report.get"), list: count("report.list"), schedules: count("report.schedules") };
  listener({ loadId: "load-a" });
  listener({ loadId: null });
  await settle();
  assert.equal(count("report.get"), before.get, "the same load, or a load in progress, rereads nothing");

  // The run finished in the gap between connections: no event ever arrives for it.
  store.runs = [{ ...going, phase: "completed", message: "completed", unread: true, finished_at: "2026-12-04T15:00:00.000Z", artifact: run().artifact }];
  listener({ loadId: "load-b" });
  await settle();
  assert.equal(model.current.active, null);
  assert.match(model.current.outcome.text, /finished/);
  assert.ok(count("report.list") > before.list);
  assert.ok(count("report.schedules") > before.schedules);
  model.dispose();
});

test("review 3: schedules reread on every report event, also while a run is followed, and when it ends", async () => {
  const going = running();
  const { bridge, store, model } = fixture({ runs: [going], schedules: [schedule()] });
  model.attach();
  await settle();
  assert.equal(model.current.active.id, going.id);
  const before = bridge.callsOf("report.schedules").length;
  updated(bridge, going);
  await settle();
  assert.equal(bridge.callsOf("report.schedules").length, before + 1, "a progress event while following a run");
  updated(bridge, run({ id: "0190a000-0000-7000-8000-0000000000aa", phase: "running", trigger: "scheduled" }));
  await settle();
  assert.equal(bridge.callsOf("report.schedules").length, before + 2, "another run's event");

  // Finished via Cancel's answer, with no event: schedules still reread.
  bridge.on("report.cancel", () => ({ report: { ...going, phase: "interrupted", message: "cancelled" }, cancelled: true, receipt: {} }));
  store.runs = [];
  await model.cancel();
  await settle();
  assert.equal(bridge.callsOf("report.schedules").length, before + 3, "the followed run ended");
  model.dispose();
});

test("review 5: a matching run already going is said and followed, not shown as a new run", async () => {
  const theirs = running({ trigger: "scheduled", message: "scanning transcripts" });
  const bridge = new FakeBridge();
  bridge.on("report.schedules", () => ({ schedules: [] }));
  bridge.on("report.list", () => ({ reports: [], unread: 0 }));
  bridge.on("report.generate", () => ({ report: theirs, existing: true, receipt: {} }));
  const model = reportsModelFor(bridge);
  const detach = model.attach();
  await settle();
  await model.run({ kind: "token_usage", period: "30d", params: {} });
  assert.equal(model.current.notice, "A matching run is already going.");
  assert.equal(model.current.active.id, theirs.id, "Cancel and progress act on the run that is going");
  const html = renderToStaticMarkup(createElement(ReportsSettings, { ctx: { bridge } }));
  assert.ok(html.includes("A matching run is already going."));
  assert.ok(html.includes("Scanning transcripts…"));
  detach();
  model.dispose();
});

test("review 7: the first reads retry E_NOT_READY at 1, 2, then 4 s while mounted, then show the error", async () => {
  const notReady = () => Object.assign(new Error("kairosd is starting"), { code: "E_NOT_READY" });
  const { bridge, model, delays } = fixture({ schedules: [schedule()] });
  let schedulesCalls = 0;
  bridge.on("report.schedules", () => (++schedulesCalls <= 2 ? notReady() : { schedules: [schedule()] }));
  bridge.on("report.list", () => notReady());
  model.attach();
  await settle();
  assert.equal(model.current.schedules.length, 1, "schedules loaded on the third try");
  assert.equal(model.current.schedulesError, null);
  assert.deepEqual(bridge.callsOf("report.list").length, 4, "one read and three retries");
  assert.deepEqual([...delays].sort((a, b) => a - b), [1000, 1000, 2000, 2000, 4000]);
  assert.deepEqual([...NOT_READY_RETRY_MS], [1000, 2000, 4000]);
  assert.match(model.current.historyError, /starting/);
  model.dispose();
});

test("review 7: an unmount stops the retries; the next mount reads again", async () => {
  const { bridge, model } = fixture();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const gated = new ReportsModel(bridge, { delay: () => gate });
  bridge.on("report.list", () => Object.assign(new Error("starting"), { code: "E_NOT_READY" }));
  const detach = gated.attach();
  await settle();
  detach();
  release();
  await settle();
  assert.equal(bridge.callsOf("report.list").length, 1, "no retry once no card is mounted");
  assert.equal(gated.current.historyError, null, "no error shown for a read the user left");
  gated.attach();
  await settle();
  assert.ok(bridge.callsOf("report.list").length > 1, "the next mount reads again");
  gated.dispose();
  model.dispose();
});

test("review 8: a missing report file shows the error and the path, without 'saved at the path above'", async () => {
  const bridge = new FakeBridge();
  const report = run({ unread: false });
  bridge.on("report.schedules", () => ({ schedules: [] }));
  bridge.on("report.list", () => ({ reports: [report], unread: 0 }));
  bridge.on("report.get", () => Object.assign(new Error("the report's artifact is missing"), { code: "E_NOT_FOUND" }));
  const model = reportsModelFor(bridge);
  const detach = model.attach();
  await settle();
  await model.open(report);
  const html = renderToStaticMarkup(createElement(ReportsSettings, { ctx: { bridge } }));
  assert.ok(html.includes("artifact is missing"));
  assert.ok(html.includes("/s/reports/2026-12-04/a1.md"));
  assert.ok(!html.includes("saved at the path above"));
  detach();
  model.dispose();
});

test("review 5b: a report over 40,000 bytes of Markdown is not fetched, but is marked read and shows its path", async () => {
  const { INLINE_REPORT_MAX_BYTES, tooLargeToShow } = await import("../dist/renderer/api/reports.js");
  assert.equal(INLINE_REPORT_MAX_BYTES, 40_000);
  const big = run({ artifact: { ...run().artifact, bytes: 40_001 } });
  const edge = run({ id: "0190a000-0000-7000-8000-0000000000f9", unread: false, artifact: { ...run().artifact, bytes: 40_000 } });
  assert.equal(tooLargeToShow(big), true);
  assert.equal(tooLargeToShow(edge), false, "exactly the limit still shows inline");
  assert.equal(tooLargeToShow(run({ artifact: null, phase: "failed" })), false);

  const bridge = new FakeBridge();
  bridge.on("report.schedules", () => ({ schedules: [] }));
  bridge.on("report.list", () => ({ reports: [big, edge], unread: 1 }));
  bridge.on("report.get", (body) => ({ report: edge, markdown: "# Small", data: {}, echo: body }));
  bridge.on("report.mark_read", () => ({ report: { ...big, unread: false }, receipt: {} }));
  const model = reportsModelFor(bridge);
  const detach = model.attach();
  await settle();
  await model.open(big);
  await settle();
  assert.equal(bridge.callsOf("report.get").length, 0, "no content request that could pass the relay's frame cap");
  assert.equal(bridge.callsOf("report.mark_read")[0].body.report_id, big.id, "opening still marks it read");
  assert.equal(model.current.opened.tooLarge, true);
  assert.equal(model.current.opened.loading, false);
  const html = renderToStaticMarkup(createElement(ReportsSettings, { ctx: { bridge } }));
  assert.ok(html.includes("This report is too large to show here."));
  assert.ok(html.includes("/s/reports/2026-12-04/a1.md"));
  assert.ok(!html.includes("saved at the path above"));

  await model.open(edge);
  await settle();
  assert.deepEqual(bridge.callsOf("report.get")[0].body, { report_id: edge.id, content: true });
  assert.equal(model.current.opened.markdown, "# Small");
  detach();
  model.dispose();
});
