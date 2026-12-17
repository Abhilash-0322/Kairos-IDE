// F3's "no polling storm at 30 sessions" (master plan §1.1 F3, outline 3.4 gate,
// M16-C4 at 30 sessions; KAI-119). The real renderer runs in headless Chrome
// against the in-memory demo daemon seeded with 30 live sessions in the
// selected project: the full workbench (queue rail plus Supervise's
// multiplexer of attached terminals) in one page, the compact queue window in
// another. After both settle, they sit idle for 5 minutes of page time, and
// the daemon must see 0 requests from either page: nothing the app sends may
// be caused by a clock.
//
// The idle window runs on a time warp: a script installed before the app
// scales Date, performance.now, setTimeout, and setInterval by WARP, so a
// timer-driven request fires WARP times sooner and 5 page minutes take
// 300/WARP real seconds. The method's own check: Focus Queue's 60 s polling
// (the outline's anti-pattern fixture) is injected into the workbench page
// for a second idle window and must be caught, about one task.list per page
// minute.
//
//   node apps/desktop/test/live/no-polling/no-polling.mjs [--streaming] [--out report.json]
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startChrome } from "../four-panel/chrome.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "../../..");
const WIDTH = 1440;
const HEIGHT = 900;
export const SESSIONS = 30;
export const IDLE_PAGE_MS = 5 * 60_000;
export const WARP = 20;
/** Focus Queue's polling period, the anti-pattern fixture. */
export const FQ_POLL_MS = 60_000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Installed before any page script: page time runs WARP times faster than real time. */
const TIME_WARP = (warp) => String.raw`(() => {
  const W = ${warp};
  const RealDate = Date, realNow = RealDate.now.bind(RealDate), realPerf = performance.now.bind(performance);
  const t0 = realNow(), p0 = realPerf();
  const warped = () => t0 + (realNow() - t0) * W;
  class WarpDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(warped()); else super(...args); }
    static now() { return warped(); }
  }
  globalThis.Date = WarpDate;
  performance.now = () => p0 + (realPerf() - p0) * W;
  const st = globalThis.setTimeout.bind(globalThis), si = globalThis.setInterval.bind(globalThis);
  globalThis.setTimeout = (fn, ms = 0, ...rest) => st(fn, Math.max(0, Number(ms) / W), ...rest);
  globalThis.setInterval = (fn, ms = 0, ...rest) => si(fn, Math.max(1, Number(ms) / W), ...rest);
  globalThis.__warp = { factor: W, pageNow: () => warped() };
})();`;

/**
 * `streaming: true` keeps the demo's agents writing output (the attached terminals receive it and
 * return credit); false holds the transcripts still, so any request is unprompted.
 */
export async function runNoPolling({ log = () => {}, outPath = null, sessions = SESSIONS, idlePageMs = IDLE_PAGE_MS, warp = WARP, streaming = false } = {}) {
  const report = { started_at: new Date().toISOString(), sessions, idle_page_ms: idlePageMs, warp, streaming, pages: {}, fixture: null, failures: [] };
  const fail = (message) => { report.failures.push(message); log(`FAIL ${message}`); };
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: join(appRoot, "test/live/demo/vite.demo.config.mjs"),
    cacheDir: join(appRoot, "node_modules/.vite-no-polling"),
    define: { "import.meta.env.VITE_KAIROS_PROBE": JSON.stringify("1") },
    server: { port: 0, strictPort: false, hmr: false },
    logLevel: "warn",
  });
  let chrome;
  const tabs = [];
  try {
    await server.listen();
    const base = server.resolvedUrls.local[0];
    chrome = await startChrome({ width: WIDTH, height: HEIGHT });
    const until = async (what, check, ms = 30_000) => {
      const end = Date.now() + ms;
      let last;
      for (;;) {
        try { last = await check(); if (last) return last; } catch (error) { last = error.message; }
        if (Date.now() > end) throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
        await sleep(100);
      }
    };
    const open = async (name, query, ready) => {
      const tab = await chrome.openPage();
      tabs.push(tab);
      await tab.page("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
      await tab.page("Page.addScriptToEvaluateOnNewDocument", { source: TIME_WARP(warp) });
      await tab.page("Page.navigate", { url: `${base}test/live/demo/index.html${query}` });
      await until(`the ${name} page`, () => tab.evaluate(`typeof window.__kairosDemo === "object" && (${ready})`), 60_000);
      return { name, ...tab, counts: () => tab.evaluate("window.__kairosDemo.daemon.requestCounts()") };
    };
    /** Settled: no request in flight and the counts unchanged for 2 real seconds. */
    const settle = async (tab) => {
      let last = null;
      let since = Date.now();
      await until(`${tab.name} to settle`, async () => {
        const now = JSON.stringify(await tab.counts());
        const pending = await tab.evaluate("window.__kairosDemo.daemon.activity().pending");
        if (now !== last || pending !== 0) { last = now; since = Date.now(); return false; }
        return Date.now() - since >= 2_000;
      }, 60_000);
    };
    const total = (counts) => Object.values(counts).reduce((n, v) => n + v, 0);
    const diff = (before, after) => Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v - (before[k] ?? 0)]).filter(([, v]) => v !== 0));

    // ------------------------------------------------------------ the two windows
    const query = `?fresh=1${streaming ? "" : "&live=0"}&sessions=${sessions}`;
    const workbench = await open("workbench", query, `typeof window.__kairosWorkbench === "object" && document.querySelectorAll(".agent-row").length > 0`);
    await workbench.evaluate(`window.__kairosWorkbench.setMode("supervise")`);
    const compact = await open("compact queue", `${query}&surface=queue`, `document.querySelector('.compact-queue[data-phase="ready"]') !== null`);
    await settle(workbench);
    await settle(compact);

    const shown = {
      workbench: await workbench.evaluate(`({ agentRows: document.querySelectorAll(".agent-row").length, terminals: document.querySelectorAll(".xterm").length })`),
      compact: await compact.evaluate(`({ rows: document.querySelectorAll(".compact-queue-row").length, pills: document.querySelectorAll(".compact-queue-agents .fq-status-pill").length })`),
    };
    log(`shown: ${JSON.stringify(shown)}`);
    if (shown.compact.pills < sessions) fail(`the compact queue shows ${shown.compact.pills} agents, fewer than ${sessions}`);
    if (shown.workbench.agentRows < sessions) fail(`the rail shows ${shown.workbench.agentRows} agent rows, fewer than ${sessions}`);
    if (shown.workbench.terminals === 0) fail("Supervise attached no terminal");

    // ------------------------------------------------------------ the idle window
    const idle = async (pages) => {
      const before = await Promise.all(pages.map(async (p) => ({ counts: await p.counts(), at: await p.evaluate("window.__warp.pageNow()") })));
      await sleep(Math.ceil(idlePageMs / warp) + 250);
      return Promise.all(pages.map(async (p, i) => {
        const counts = await p.counts();
        const pageMs = (await p.evaluate("window.__warp.pageNow()")) - before[i].at;
        return { page: p.name, page_ms: Math.round(pageMs), requests: total(counts) - total(before[i].counts), by_type: diff(before[i].counts, counts), loaded_with: total(before[i].counts) };
      }));
    };
    const quiet = await idle([workbench, compact]);
    for (const row of quiet) {
      report.pages[row.page] = { ...row, shown: shown[row.page === "workbench" ? "workbench" : "compact"] };
      log(`${row.page}: ${row.requests} requests in ${row.page_ms} page ms (${row.loaded_with} to load) ${JSON.stringify(row.by_type)}`);
      if (row.page_ms < idlePageMs) fail(`${row.page}: only ${row.page_ms} page ms passed`);
      if (row.requests !== 0) fail(`${row.page}: ${row.requests} requests with no event or user action ${JSON.stringify(row.by_type)}`);
    }

    // ------------------------------------------------------------ the anti-pattern fixture
    const projectId = await workbench.evaluate("window.__kairosDemo.ids.projects.kairos");
    await workbench.evaluate(`window.__fqPoll = setInterval(() => { void window.__kairosDemo.bridge.ksp.call("task.list", { project_id: ${JSON.stringify(projectId)}, statuses: ["backlog", "in-progress", "qa"], cursor: null, limit: 100 }).catch(() => {}); }, ${FQ_POLL_MS})`);
    const [polled] = await idle([workbench]);
    await workbench.evaluate("clearInterval(window.__fqPoll)");
    const expected = Math.floor(polled.page_ms / FQ_POLL_MS);
    report.fixture = { poll_ms: FQ_POLL_MS, expected_at_least: expected, ...polled };
    log(`fixture: ${polled.requests} requests in ${polled.page_ms} page ms (expected at least ${expected}) ${JSON.stringify(polled.by_type)}`);
    if (expected < 4 || polled.requests < expected) fail(`the method missed Focus Queue-style polling: ${polled.requests} requests, expected at least ${expected}`);

    for (const tab of [workbench, compact]) {
      if (tab.exceptions.length > 0) fail(`${tab.name} page exceptions: ${tab.exceptions.slice(0, 3).join(" | ")}`);
    }
  } catch (error) {
    fail(error.stack ?? String(error));
  } finally {
    for (const tab of tabs) await tab.close().catch(() => {});
    await chrome?.close().catch(() => {});
    await server.close().catch(() => {});
    report.finished_at = new Date().toISOString();
    if (outPath !== null) writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  return report;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: "string" }, streaming: { type: "boolean", default: false } } });
  const report = await runNoPolling({ log: (line) => console.log(line), outPath: values.out ?? null, streaming: values.streaming });
  console.log(report.failures.length === 0 ? "PASS" : `FAIL (${report.failures.length})`);
  process.exitCode = report.failures.length === 0 ? 0 : 1;
}
