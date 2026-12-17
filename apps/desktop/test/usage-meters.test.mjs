// KAI-173: the status bar's provider usage-limit meters. The feed reads usage.limits when the first
// meter mounts, after agent events at most once a minute (trailing), and once after the earliest
// reset, never on an interval; it stops on a connection that cannot read it. The meters render
// bars, percents, or initials, whichever fits, with the hover text naming each window's reset.
// Build first: pnpm exec tsc -b apps/desktop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  FAILED_READ_NOTE, USAGE_LIMITS_MIN_GAP_MS, UsageLimitsFeed, barWindows, displayProviders, projectProviders, visibleProviders, durationText, movesUsage, nextReset, parseUsageLimits, providerTitle, usageDetails, usageTone,
} from "../dist/renderer/usage-limits/model.js";
import { DETAILS_WIDTH, UsageDetails, UsageMeters, detailsPosition, fittingMode } from "../dist/renderer/usage-limits/UsageMeters.js";
import { StatusBar } from "../dist/renderer/shell/StatusBar.js";
import { settle } from "./workbench-fakes.mjs";

const NOW = Date.parse("2026-12-08T01:40:00.000Z");
const BODY = {
  providers: [
    { provider: "claude", windows: [{ window: "weekly", used_percent: 18, resets_at: "2026-12-14T17:00:00.000Z" }, { window: "five_hour", used_percent: 29, resets_at: "2026-12-08T04:20:00.000Z" }], observed_at: "2026-12-08T01:39:00.000Z", stale: false, note: null },
    { provider: "codex", windows: [{ window: "weekly", used_percent: 92.4, resets_at: "2026-12-10T20:59:10.000Z" }], observed_at: "2026-12-07T21:48:02.926Z", stale: false, note: null },
    { provider: "kimi", windows: [], observed_at: null, stale: true, note: "Kimi sign-in expired; it renews when Kimi Code runs" },
  ],
};

class ManualTimers {
  constructor() { this.pending = new Map(); this.next = 1; }
  set(fn, ms) { const id = this.next++; this.pending.set(id, { fn, ms }); return id; }
  clear(id) { this.pending.delete(id); }
  delays() { return [...this.pending.values()].map((p) => p.ms); }
  async fire() {
    const entries = [...this.pending];
    this.pending.clear();
    for (const [, { fn }] of entries) fn();
    await settle();
  }
}

function feedWith(answer) {
  const calls = [];
  let now = NOW;
  const timers = new ManualTimers();
  const feed = new UsageLimitsFeed(async (type, body) => { calls.push({ type, body }); return answer(); }, { now: () => now, timers });
  return { feed, calls, timers, advance: (ms) => { now += ms; } };
}

test("a body parses into ordered windows; malformed rows and windows drop", () => {
  const rows = parseUsageLimits({ providers: [...BODY.providers, { provider: 3 }, { provider: "x", windows: [{ window: "hourly", used_percent: 1 }, { window: "weekly", used_percent: "9" }] }] });
  assert.deepEqual(rows.map((r) => [r.label, r.windows.map((w) => w.window)]), [["Claude", ["five_hour", "weekly"]], ["Codex", ["weekly"]], ["Kimi", []], ["x", []]]);
  assert.equal(rows[0].windows[0].resetsAt, Date.parse("2026-12-08T04:20:00.000Z"));
  assert.equal(rows[2].stale, true);
  assert.deepEqual(parseUsageLimits(null), []);
  assert.deepEqual(["ok", "warn", "full"], [usageTone(69.9), usageTone(70), usageTone(90)]);
  assert.ok(movesUsage("session.state_changed") && movesUsage("runtime.ended") && movesUsage("attention.raised") && movesUsage("agent.report"));
  assert.ok(!movesUsage("task.updated") && !movesUsage("project.created"));
});

test("the feed reads once on mount, then only after nudges, at most once a minute (trailing)", async () => {
  const { feed, calls, timers, advance } = feedWith(async () => BODY);
  const stop = feed.subscribe(() => {});
  await settle();
  assert.equal(calls.length, 1, "one read on mount");
  assert.deepEqual(calls[0], { type: "usage.limits", body: {} });
  assert.equal(feed.getSnapshot().providers.length, 3);
  assert.deepEqual(timers.delays(), [Date.parse("2026-12-08T04:20:00.000Z") - NOW], "only the local reset re-render is scheduled: no interval");

  feed.nudge();
  feed.nudge();
  await settle();
  assert.equal(calls.length, 1, "a nudge inside the minute waits");
  assert.equal(timers.delays().filter((d) => d === USAGE_LIMITS_MIN_GAP_MS).length, 1, "one trailing read for any number of nudges");
  advance(USAGE_LIMITS_MIN_GAP_MS);
  const [trailing] = [...timers.pending].find(([, t]) => t.ms === USAGE_LIMITS_MIN_GAP_MS);
  const { fn } = timers.pending.get(trailing);
  timers.pending.delete(trailing);
  fn();
  await settle();
  assert.equal(calls.length, 2);

  advance(USAGE_LIMITS_MIN_GAP_MS + 1);
  feed.nudge();
  await settle();
  assert.equal(calls.length, 3, "past the minute a nudge reads at once");

  stop();
  assert.deepEqual(timers.delays(), [], "the last meter unmounting clears every timer");
  feed.nudge();
  await settle();
  assert.equal(calls.length, 3, "nothing reads with no meter mounted");
});

test("resets never read: with only the clock moving, every timer fires and no request is sent (review finding 1, the reviewer's R1)", async () => {
  // The reviewer's R1 used resets 2 minutes after each answer; the old feed read at each one.
  let now = NOW;
  let calls = 0;
  const pending = new Map();
  let id = 0;
  const timers = { set(fn, ms) { const key = ++id; pending.set(key, { fn, at: now + ms }); return key; }, clear(key) { pending.delete(key); } };
  const body = () => ({ providers: [{ provider: "claude", windows: [{ window: "five_hour", used_percent: 80, resets_at: new Date(now + 120_000).toISOString() }, { window: "weekly", used_percent: 10, resets_at: new Date(now + 400_000).toISOString() }], observed_at: new Date(now).toISOString(), stale: false, note: null }] });
  const feed = new UsageLimitsFeed(async () => { calls += 1; return body(); }, { now: () => now, timers });
  const stop = feed.subscribe(() => {});
  await settle();
  assert.equal(calls, 1);
  let fired = 0;
  while (pending.size > 0 && fired < 10) {
    const [key, timer] = [...pending].sort((a, b) => a[1].at - b[1].at)[0];
    pending.delete(key);
    now = timer.at;
    timer.fn();
    fired += 1;
    await settle();
  }
  assert.equal(calls, 1, "no request after mount without an event or user action");
  assert.equal(fired, 2, "one local re-render per reset, then nothing pending");
  const [p] = displayProviders(feed.getSnapshot());
  assert.deepEqual(p.windows.map((w) => w.unknown), [true, true], "both windows reset since the reading: unknown, not 0 %");
  assert.equal(p.stale, true);
  assert.equal(p.note, "5-hour and weekly window reset since this reading; no new reading yet");
  stop();
});

test("a failed read keeps the numbers but marks them stale with a note and their real age (review finding 4, the reviewer's R4)", async () => {
  let fail = false;
  const f = feedWith(async () => { if (fail) throw new Error("socket closed"); return BODY; });
  f.feed.subscribe(() => {});
  await settle();
  assert.equal(displayProviders(f.feed.getSnapshot())[0].stale, false);
  fail = true;
  f.advance(USAGE_LIMITS_MIN_GAP_MS + 1);
  f.feed.nudge();
  await settle();
  const state = f.feed.getSnapshot();
  assert.equal(state.failed, true);
  assert.equal(state.readAt, NOW, "readAt stays the last answer's time");
  const [claude, , kimi] = displayProviders(state);
  assert.equal(claude.stale, true);
  assert.equal(claude.note, FAILED_READ_NOTE);
  assert.equal(kimi.note, `${FAILED_READ_NOTE}. Kimi sign-in expired; it renews when Kimi Code runs`);
  assert.match(providerTitle(claude, state.clock), /\nAs of .+\n/, "the hover text gives the reading's own time");
  fail = false;
  f.advance(USAGE_LIMITS_MIN_GAP_MS + 1);
  f.feed.nudge();
  await settle();
  assert.equal(f.feed.getSnapshot().failed, false, "the next answer clears it");
  assert.equal(displayProviders(f.feed.getSnapshot())[0].stale, false);
});

test("only resets after the reading turn a window unknown; nextReset ignores the rest", () => {
  const state = { providers: parseUsageLimits(BODY), unsupported: false, readAt: NOW, clock: NOW, failed: false };
  assert.equal(nextReset(state), Date.parse("2026-12-08T04:20:00.000Z"));
  const later = { ...state, clock: Date.parse("2026-12-08T05:00:00Z") };
  const [claude, codex] = displayProviders(later);
  assert.deepEqual(claude.windows.map((w) => [w.window, w.unknown]), [["five_hour", true], ["weekly", false]]);
  assert.equal(codex.windows[0].unknown, false);
  assert.match(providerTitle(claude, later.clock), /5-hour: unknown since its reset at .+ \(was 29%\)/);
  assert.equal(nextReset(later), Date.parse("2026-12-10T20:59:10.000Z"));
  // A reading taken after the reset time is about the new window.
  const fresh = { ...later, providers: parseUsageLimits({ providers: [{ ...BODY.providers[0], observed_at: "2026-12-08T04:30:00.000Z" }] }) };
  assert.equal(displayProviders(fresh)[0].windows[0].unknown, false);
});

test("a connection that cannot read usage.limits stops asking; other failures keep the last reading", async () => {
  const gone = feedWith(async () => { throw Object.assign(new Error("unknown"), { code: "E_UNKNOWN_TYPE" }); });
  gone.feed.subscribe(() => {});
  await settle();
  assert.equal(gone.feed.getSnapshot().unsupported, true);
  gone.advance(10 * USAGE_LIMITS_MIN_GAP_MS);
  gone.feed.nudge();
  await settle();
  assert.equal(gone.calls.length, 1);
  assert.deepEqual(gone.timers.delays(), []);

  let fail = false;
  const flaky = feedWith(async () => { if (fail) throw new Error("socket closed"); return BODY; });
  flaky.feed.subscribe(() => {});
  await settle();
  fail = true;
  flaky.advance(USAGE_LIMITS_MIN_GAP_MS);
  flaky.feed.nudge();
  await settle();
  assert.equal(flaky.calls.length, 2);
  assert.equal(flaky.feed.getSnapshot().providers.length, 3, "the last reading stays");
  assert.equal(flaky.feed.getSnapshot().unsupported, false);
});

test("the richest mode that fits wins; nothing measured shows bars", () => {
  const widths = { bars: 500, short: 420, percent: 300, compact: 180, mini: 120 };
  assert.equal(fittingMode({ avail: 0, ...widths }), "bars");
  assert.equal(fittingMode({ avail: 600, ...widths }), "bars");
  assert.equal(fittingMode({ avail: 450, ...widths }), "short", "KAI-203: shorter bars before no bars");
  assert.equal(fittingMode({ avail: 400, ...widths }), "percent");
  assert.equal(fittingMode({ avail: 200, ...widths }), "compact");
  assert.equal(fittingMode({ avail: 150, ...widths }), "mini");
  assert.equal(fittingMode({ avail: 50, ...widths }), "mini", "the narrowest form stays rather than vanish");
});

test("the hover text names each window's use and reset, and why a reading is stale", () => {
  const [claude, codex, kimi] = displayProviders({ providers: parseUsageLimits(BODY), unsupported: false, readAt: NOW, clock: NOW, failed: false });
  const title = providerTitle(claude, NOW);
  assert.match(title, /^Claude usage limits\n5-hour: 29% used, resets .+\nWeekly: 18% used, resets \w{3} .+$/);
  assert.equal(providerTitle(kimi, NOW), "Kimi usage limits\nNo reading yet\nKimi sign-in expired; it renews when Kimi Code runs");
  assert.match(providerTitle(codex, NOW), /^Codex usage limits\nWeekly: 92% used, resets \w{3} .+\nAs of .+$/, "a reading hours old says when it was taken");
  assert.doesNotMatch(title, /As of/, "a fresh one does not");
});

test("KAI-203: the details say how long until each window resets, and when", () => {
  assert.deepEqual([59_999, 60_000, 14 * 60_000 + 59_000, 2 * 3_600_000, 2 * 3_600_000 + 14 * 60_000, 4 * 86_400_000, 4 * 86_400_000 + 3 * 3_600_000 + 59 * 60_000].map(durationText),
    ["under a minute", "1m", "14m", "2h", "2h 14m", "4d", "4d 3h"]);
  const [claude, codex, kimi] = displayProviders({ providers: parseUsageLimits(BODY), unsupported: false, readAt: NOW, clock: NOW, failed: false });
  const c = usageDetails(claude, NOW);
  assert.deepEqual(c.rows.map((r) => [r.name, r.usedPercent]), [["5-hour", 29], ["Weekly", 18]]);
  assert.match(c.rows[0].reset, /^Resets in 2h 40m · \d/, "the 5-hour window resets at 04:20, 2h 40m after 01:40");
  assert.match(c.rows[1].reset, /^Resets in 6d 15h · \w{3} /, "a reset a day or more away names its weekday");
  assert.equal(c.asOf, null);
  assert.match(usageDetails(codex, NOW).asOf, /^As of /, "an hours-old reading says when it was taken");
  assert.deepEqual(usageDetails(kimi, NOW), { rows: [], asOf: null, note: "Kimi sign-in expired; it renews when Kimi Code runs" });
  const later = Date.parse("2026-12-08T05:00:00.000Z");
  const [reset] = displayProviders({ providers: parseUsageLimits(BODY), unsupported: false, readAt: NOW, clock: later, failed: false });
  assert.match(usageDetails(reset, later).rows[0].reset, /^Reset at .+ · was 29%, no new reading yet$/);
  const html = renderToStaticMarkup(createElement(UsageDetails, { p: claude, now: NOW }));
  assert.match(html, /usage-details-name">Claude usage limits<.*usage-details-window">5-hour<.*usage-bar-fill tone-ok" style="width:29%".*>29% used<.*usage-details-reset">Resets in 2h 40m/s);
  assert.match(renderToStaticMarkup(createElement(UsageDetails, { p: kimi, now: NOW })), /No reading yet<\/div><div class="usage-details-note">Kimi sign-in expired/);
});

test("KAI-203: the card rises from above its provider and stays inside the window", () => {
  const viewport = { width: 1440, height: 900 };
  assert.deepEqual(detailsPosition({ left: 600, right: 700, top: 876 }, viewport), { left: 650 - DETAILS_WIDTH / 2, bottom: 30 });
  assert.equal(detailsPosition({ left: 0, right: 40, top: 876 }, viewport).left, 8);
  assert.equal(detailsPosition({ left: 1400, right: 1440, top: 876 }, viewport).left, 1440 - DETAILS_WIDTH - 8);
});

test("the status bar puts the meters between the coordinator line and the mode; with none, a spacer", () => {
  const withMeters = renderToStaticMarkup(createElement(StatusBar, { left: "Coordinator ready", center: createElement("div", { className: "usage-meters" }), right: "Supervised mode" }));
  assert.match(withMeters, /status-left">Coordinator ready<\/span><div class="usage-meters"><\/div><span class="status-right">Supervised mode/);
  assert.match(renderToStaticMarkup(createElement(StatusBar, { left: "a", right: "b" })), /<span class="spacer"><\/span>/);
});

test("the meters render nothing before a reading, so the first paint matches the old bar", () => {
  const bridge = { ksp: { call: async () => BODY } };
  const html = renderToStaticMarkup(createElement(UsageMeters, { bridge }));
  assert.equal(html, '<div class="usage-meters" data-mode="bars"></div>');
});

test("with a reading, every enabled provider shows its windows; stale and empty ones are marked", async () => {
  const { usageLimitsFeedFor } = await import("../dist/renderer/usage-limits/model.js");
  // This render runs on the real clock, so the fixture's resets sit in the future from now (a fixed
  // date turned the 5-hour window unknown once it passed).
  const at = (ms) => new Date(Date.now() + ms).toISOString();
  const [claude, codex, kimi] = BODY.providers;
  const live = { providers: [
    { ...claude, windows: [{ ...claude.windows[0], resets_at: at(6 * 86_400_000) }, { ...claude.windows[1], resets_at: at(3 * 3_600_000) }], observed_at: at(-60_000) },
    { ...codex, windows: [{ ...codex.windows[0], resets_at: at(2 * 86_400_000) }], observed_at: at(-3_600_000) },
    kimi,
  ] };
  const bridge = { ksp: { call: async () => live } };
  const stop = usageLimitsFeedFor(bridge).subscribe(() => {});
  await settle();
  const html = renderToStaticMarkup(createElement(UsageMeters, { bridge }));
  stop();
  assert.match(html, /aria-label="Usage limits"/);
  const shown = html.slice(0, html.indexOf('class="usage-measure"'));
  assert.match(shown, /usage-provider-name">Claude<.*usage-window-label">5h<.*usage-bar-fill tone-ok" style="width:29%".*>29%</s);
  assert.doesNotMatch(shown.slice(0, shown.indexOf('data-provider="codex"')), /usage-window-label">Wk</, "KAI-203: Claude's bar shows only its 5-hour session");
  assert.match(shown, /data-provider="claude" title="[^"]*Weekly: 18% used/, "its weekly window stays in the hover text");
  assert.match(shown, /usage-provider-name">Codex<.*usage-window-label">Wk<.*usage-bar-fill tone-full" style="width:92.4%".*usage-pct tone-full">92%</s);
  assert.match(shown, /class="usage-provider stale"[^>]*><span class="usage-provider-name">Kimi<\/span><span class="usage-empty">—/);
  assert.equal((shown.match(/<button type="button" class="usage-provider[^"]*"[^>]*aria-haspopup="dialog" aria-expanded="false"/g) ?? []).length, 3, "KAI-203: each shown provider opens its details");
  const measure = html.slice(html.indexOf('class="usage-measure"'));
  assert.doesNotMatch(measure, /aria-haspopup/);
  assert.equal((measure.match(/tabindex="-1"/g) ?? []).length, 15, "the measured copies (5 modes x 3) are never focusable");
  assert.match(measure, /data-mode="short".*usage-window-label">5h<\/span><span class="usage-bar"/s, "short mode keeps the bars (CSS makes them shorter)");
  assert.match(measure, /data-mode="percent".*usage-window-label">5h<\/span><span class="usage-pct tone-ok">29%/s, "percent mode drops the bars");
  assert.match(measure, /data-mode="compact".*usage-provider-name">Claude<\/span><span class="usage-pct"><span class="tone-ok">29<\/span>%/s, "compact mode: name and percent");
  assert.match(measure, /data-mode="mini".*usage-provider-name">Cl<\/span>.*usage-provider-name">Cx<\/span>.*usage-provider-name">Ki<\/span>/s, "mini mode: two letters, so Claude and Codex differ");
});

test("a window that reset since the reading shows — with an empty bar in every mode", async () => {
  const { usageLimitsFeedFor } = await import("../dist/renderer/usage-limits/model.js");
  const past = { providers: [{ provider: "claude", windows: [{ window: "five_hour", used_percent: 80, resets_at: "2020-01-01T05:00:00.000Z" }, { window: "weekly", used_percent: 18, resets_at: "2999-01-01T00:00:00.000Z" }], observed_at: "2020-01-01T01:00:00.000Z", stale: false, note: null }] };
  const bridge = { ksp: { call: async () => past } };
  const stop = usageLimitsFeedFor(bridge).subscribe(() => {});
  await settle();
  const html = renderToStaticMarkup(createElement(UsageMeters, { bridge }));
  stop();
  const shown = html.slice(0, html.indexOf('class="usage-measure"'));
  assert.match(shown, /class="usage-provider stale"/);
  assert.match(shown, /usage-window-label">5h<\/span><span class="usage-bar" aria-hidden="true"><span class="usage-bar-fill tone-unknown" style="width:0%"><\/span><\/span><span class="usage-pct tone-unknown">—</);
  assert.match(html, /data-mode="mini".*usage-provider-name">Cl<\/span><span class="usage-pct"><span class="tone-unknown">—<\/span>%/s);
});

test("KAI-203: daily and monthly windows parse in order; new providers get names", () => {
  const [kimi, copilot, gemini] = parseUsageLimits({ providers: [
    { provider: "kimi", windows: [{ window: "monthly", used_percent: 31.5, resets_at: null }, { window: "five_hour", used_percent: 12, resets_at: null }], observed_at: null, stale: false, note: null },
    { provider: "copilot", windows: [{ window: "monthly", used_percent: 41.5, resets_at: "2027-01-01T00:00:00.000Z" }], observed_at: null, stale: false, note: null },
    { provider: "gemini", windows: [{ window: "weekly", used_percent: 3, resets_at: null }, { window: "daily", used_percent: 8, resets_at: null }], observed_at: null, stale: false, note: null },
  ] });
  assert.deepEqual([kimi, copilot, gemini].map((p) => [p.label, p.windows.map((w) => w.window)]), [["Kimi", ["five_hour", "monthly"]], ["Copilot", ["monthly"]], ["Gemini", ["daily", "weekly"]]]);
  const [k] = displayProviders({ providers: [kimi], unsupported: false, readAt: NOW, clock: NOW, failed: false });
  assert.match(providerTitle(k, NOW), /5-hour: 12% used\nMonthly: 32% used/);
});

test("KAI-203: the bar shows only the 5-hour session when there is one, else every window", () => {
  const w = (window) => ({ window });
  assert.deepEqual(barWindows([w("five_hour"), w("weekly")]), [w("five_hour")]);
  assert.deepEqual(barWindows([w("five_hour"), w("monthly")]), [w("five_hour")], "Kimi: its monthly window is in the card");
  assert.deepEqual(barWindows([w("weekly")]), [w("weekly")], "without a session reading, what there is");
});

test("KAI-203: Kimi's card keeps the monthly window and dates its reset; Antigravity's says which models", () => {
  const [kimi, agy] = displayProviders({ providers: parseUsageLimits({ providers: [
    { provider: "kimi", windows: [{ window: "five_hour", used_percent: 0, resets_at: "2026-12-08T04:20:00.000Z" }, { window: "monthly", used_percent: 37.6, resets_at: "2026-12-25T12:00:00.000Z" }], observed_at: "2026-12-08T01:39:00.000Z", stale: false, note: null },
    { provider: "antigravity", windows: [{ window: "five_hour", used_percent: 12, resets_at: null }, { window: "weekly", used_percent: 6.2, resets_at: null }], observed_at: "2026-12-08T01:39:00.000Z", stale: false, note: null },
  ] }), unsupported: false, readAt: NOW, clock: NOW, failed: false });
  const rows = usageDetails(kimi, NOW).rows;
  assert.deepEqual(rows.map((r) => [r.name, r.usedPercent]), [["5-hour", 0], ["Monthly", 37.6]]);
  const day = new Date("2026-12-25T12:00:00.000Z").toLocaleDateString(undefined, { month: "short", day: "numeric" });
  assert.ok(rows[1].reset.startsWith(`Resets in 17d 10h · ${day} `), rows[1].reset);
  assert.equal(agy.label, "Antigravity");
  assert.match(providerTitle(agy, NOW), /^Antigravity usage limits \(Gemini models\)\n5-hour: 12% used\nWeekly: 6% used$/);
  assert.match(renderToStaticMarkup(createElement(UsageDetails, { p: agy, now: NOW })), /usage-details-scope">Gemini models<.*>5-hour<.*>Weekly</s);
});

test("KAI-203: with a project open, only its agents' signed-in providers show", async () => {
  const p = (provider) => ({ provider });
  const signedIn = [p("claude"), p("codex"), p("kimi"), p("copilot")];
  assert.deepEqual(visibleProviders(signedIn, null), signedIn, "no project (or All): every signed-in provider");
  assert.deepEqual(visibleProviders(signedIn, ["codex", "kimi", "gemini"]), [p("codex"), p("kimi")], "a provider not signed in never shows");
  assert.deepEqual(visibleProviders(signedIn, []), signedIn, "a project with no agents yet: every signed-in provider");
  assert.deepEqual(visibleProviders(signedIn, ["gemini"]), signedIn);
  assert.deepEqual(projectProviders([{ agents: [p("codex"), p("claude")] }, {}, { agents: [p("codex")] }]), ["codex", "claude"]);

  const { usageLimitsFeedFor } = await import("../dist/renderer/usage-limits/model.js");
  const bridge = { ksp: { call: async () => BODY } };
  const stop = usageLimitsFeedFor(bridge).subscribe(() => {});
  await settle();
  const html = renderToStaticMarkup(createElement(UsageMeters, { bridge, activeProviders: ["codex"] }));
  stop();
  assert.deepEqual([...html.matchAll(/data-provider="(\w+)" title/g)].map((m) => m[1]), Array(6).fill("codex"), "the shown row and its 5 measured copies");
});

test("KAI-203: a monthly reset past the longest timer never turns the window unknown early", async () => {
  const resetsAt = NOW + 40 * 86_400_000;
  const { feed, timers, advance } = feedWith(async () => ({ providers: [{ provider: "copilot", windows: [{ window: "monthly", used_percent: 40, resets_at: new Date(resetsAt).toISOString() }], observed_at: new Date(NOW).toISOString(), stale: false, note: null }] }));
  const stop = feed.subscribe(() => {});
  await settle();
  assert.deepEqual(timers.delays(), [2 ** 31 - 1]);
  advance(2 ** 31 - 1);
  await timers.fire();
  assert.equal(displayProviders(feed.getSnapshot())[0].windows[0].unknown, false);
  assert.deepEqual(timers.delays(), [resetsAt - NOW - (2 ** 31 - 1)], "it waits again for the rest");
  advance(resetsAt - NOW - (2 ** 31 - 1));
  await timers.fire();
  assert.equal(displayProviders(feed.getSnapshot())[0].windows[0].unknown, true);
  stop();
});
