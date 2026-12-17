// Real @xterm/xterm 6.0.0 jobs, run in WKWebView by tauri/run.mjs, which
// bundles this module with Node shims (KAI-007 SC2, SC3, SC6, SC8, SC16; M3-C2, C3, C6, C8, C17, C18).
// Every restore goes through ClientBinding.install into an opened, rendering
// terminal, exactly as a Kairos pane would.
import { createRequire } from "node:module";
import { createClientBinding, createHeadlessAdapter } from "@kairos/terminal-state";
import { headlessRestore, MUTATIONS, runMutation, runTrackedCase, TRACKED_CASES } from "./cases.mjs";
import { formatMismatches } from "./comparator.mjs";
import { focusReportingEnabled, mouseReportOk } from "./focus-report.mjs";
import { loadFixture, readIndex } from "./corpus.mjs";
import { openModel, writeAsync } from "./harness.mjs";
import { summarize, sweepFixture } from "./sweep.mjs";
import { COLS, ROWS, WORKLOADS } from "./bench/workloads.mjs";

const desktopRequire = createRequire(new URL("../../apps/desktop/package.json", import.meta.url));
const { Terminal } = desktopRequire("@xterm/xterm");
const encoder = new TextEncoder();
const serializer = process.env.KAI007_SERIALIZER ?? "extended";

/** An opened, rendering @xterm/xterm terminal with the client binding attached. */
export function xtermTerminal(cols, rows) {
  const host = document.createElement("div");
  host.className = "host";
  document.getElementById("hosts").appendChild(host);
  const term = new Terminal({ cols, rows, scrollback: 2000, allowProposedApi: true });
  term.open(host);
  const binding = createClientBinding(term);
  const dispose = term.dispose.bind(term);
  term.binding = binding;
  term.dispose = () => {
    binding.dispose();
    dispose();
    host.remove();
  };
  return term;
}

async function xtermRestore(meta, payload) {
  const term = xtermTerminal(meta.cols, meta.rows);
  await term.binding.install({ meta, payload }, { cols: meta.cols, rows: meta.rows });
  return term;
}

async function xtermReference(cols, rows) {
  return xtermTerminal(cols, rows);
}

function cellCenter(term, col, row) {
  const screen = term.element.querySelector(".xterm-screen");
  const rect = screen.getBoundingClientRect();
  return { screen, x: rect.left + ((col + 0.5) * rect.width) / term.cols, y: rect.top + ((row + 0.5) * rect.height) / term.rows };
}

/** Clicks a cell through real DOM events and returns every byte the terminal reports. */
async function click(term, col, row) {
  const reports = [];
  const a = term.onData((d) => reports.push(d));
  const b = term.onBinary((d) => reports.push(d));
  const { screen, x, y } = cellCenter(term, col, row);
  const init = { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true, view: window };
  screen.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
  document.dispatchEvent(new MouseEvent("mouseup", { ...init, buttons: 0 }));
  await new Promise((r) => setTimeout(r, 20));
  a.dispose();
  b.dispose();
  return reports.join("");
}

const hex = (s) => Buffer.from(s, "latin1").toString("hex");

const JOBS = {
  async mutation(say) {
    const baseline = await runMutation(null, xtermRestore);
    let failed = baseline.length > 0 ? 1 : 0;
    say({ summary: `mutation baseline (real xterm): ${baseline.length} mismatches` });
    for (const m of MUTATIONS) {
      const paths = (await runMutation(m, xtermRestore)).map((x) => x.path).sort();
      const ok = JSON.stringify(paths) === JSON.stringify([...m.expect].sort());
      if (!ok) failed += 1;
      say({ summary: `${ok ? "pass" : "FAIL"} mutation ${m.name} -> ${paths.join(", ") || "(none)"}` });
    }
    return { ok: failed === 0, failed };
  },

  async tracked(say) {
    let failed = 0;
    for (const c of TRACKED_CASES) {
      const on = await runTrackedCase(c, { restore: xtermRestore, makeReference: xtermReference });
      const off = await runTrackedCase(c, { disabled: true, restore: xtermRestore, makeReference: xtermReference });
      const ok = !on.failed && off.failed;
      if (!ok) failed += 1;
      const detail = on.failed ? `\n${formatMismatches([...on.staticMismatches, ...on.continuation], 6)}` : "";
      say({ summary: `${ok ? "pass" : "FAIL"} ${c.criterion} (${c.item}): on ${on.failed ? "MISMATCH" : "match"}, off ${off.failed ? "fails" : "DOES NOT FAIL"}${detail}` });
    }
    return { ok: failed === 0, failed };
  },

  async mouse(say) {
    // SC6 / M3-C6: after restore, a click gives an SGR report bit-identical to the uninterrupted terminal's.
    const cases = [
      { name: "1000+1006", stream: "\x1b[?1000h\x1b[?1006hclick target text", cell: [12, 5] },
      { name: "1002+1006 in alt screen", stream: "\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[10;10Halt", cell: [70, 20] },
      { name: "1003+1016 pixels", stream: "\x1b[?1003h\x1b[?1016hpixels", cell: [3, 2] },
    ];
    const vim = loadFixture({ file: "vim-edit-session.json" });
    let failed = 0;
    for (const c of cases) {
      for (const disabled of [false, true]) {
        const adapter = createHeadlessAdapter({ contentSerializer: serializer, disabledRestore: disabled ? ["mouse_encoding"] : [] });
        const model = openModel(adapter, 80, 24);
        await model.apply({ kind: "output", seq: 1, bytes: encoder.encode(c.stream), replay: false });
        const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
        const restored = await xtermRestore(snapshot.meta, snapshot.payload);
        const reference = xtermTerminal(80, 24);
        await writeAsync(reference, c.stream);
        const expected = await click(reference, ...c.cell);
        const actual = await click(restored, ...c.cell);
        const same = expected === actual && expected.length > 0;
        const ok = disabled ? !same : same;
        if (!ok) failed += 1;
        say({ summary: `${ok ? "pass" : "FAIL"} mouse ${c.name}${disabled ? " (restoration off)" : ""}: reference ${hex(expected)} restored ${hex(actual)}` });
        restored.dispose();
        reference.dispose();
        model.close();
      }
    }
    // The recorded vim session has mouse=a with ttymouse=sgr; cut mid-session.
    const cut = 20;
    const adapter = createHeadlessAdapter({ contentSerializer: serializer });
    const model = openModel(adapter, vim.fixture.cols, vim.fixture.rows);
    for (const e of vim.events.slice(0, cut)) await model.apply(e);
    const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
    const restored = await xtermRestore(snapshot.meta, snapshot.payload);
    const reference = xtermTerminal(vim.fixture.cols, vim.fixture.rows);
    for (const e of vim.events.slice(0, cut)) {
      if (e.kind === "resize") reference.resize(e.cols, e.rows);
      else await writeAsync(reference, e.bytes);
    }
    const expected = await click(reference, 20, 8);
    const actual = await click(restored, 20, 8);
    // KAI-082 mismatch M1 (KAI-075 approved, 2026-11-24): WebKit sends the
    // DECSET 1004 focus-in report (ESC [ I) before this click and Chromium
    // does not. At most one leading focus report is stripped, only when the
    // stream enabled focus reporting; see focus-report.mjs.
    const ok = mouseReportOk(expected, actual, focusReportingEnabled(vim.events.slice(0, cut)));
    if (!ok) failed += 1;
    say({ summary: `${ok ? "pass" : "FAIL"} mouse vim-edit-session cut ${cut}: reference ${hex(expected)} restored ${hex(actual)}` });
    return { ok: failed === 0, failed };
  },

  async sync(say) {
    // SC16 / M3-C17: synchronized output active at the cut is restored in real xterm.
    const { events } = loadFixture({ file: "synchronized-output.json" });
    let failed = 0;
    let checked = 0;
    for (const disabled of [false, true]) {
      const adapter = createHeadlessAdapter({ contentSerializer: serializer, disabledRestore: disabled ? ["sync_output"] : [] });
      const model = openModel(adapter, 50, 10);
      for (let i = 0; i < events.length; i++) {
        await model.apply(events[i]);
        if (!model.engineTerminal.modes.synchronizedOutputMode) continue;
        const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
        const restored = await xtermRestore(snapshot.meta, snapshot.payload);
        const restoredOn = restored.modes.synchronizedOutputMode;
        const ok = disabled ? restoredOn === false : restoredOn === true && snapshot.meta.sync_active === true;
        checked += 1;
        if (!ok) {
          failed += 1;
          say({ summary: `FAIL sync cut ${i + 1}${disabled ? " (off)" : ""}: restored mode ${restoredOn}, meta.sync_active ${snapshot.meta.sync_active}` });
        }
        restored.dispose();
      }
      model.close();
    }
    say({ summary: `${failed === 0 ? "pass" : "FAIL"} sync: ${checked} cuts inside 2026 blocks checked (on and off), ${failed} failed` });
    return { ok: failed === 0 && checked > 0, failed, checked };
  },

  async replies(say) {
    // SC8 / M3-C8 client half: a bound client answers no query during install or tail.
    const { events } = loadFixture({ file: "device-queries.json" });
    let failed = 0;
    let exercised = 0;
    for (const cut of [0, 5, 20, 40]) {
      const adapter = createHeadlessAdapter({ contentSerializer: serializer });
      const model = openModel(adapter, 80, 24);
      for (const e of events.slice(0, cut)) await model.apply(e);
      const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
      const term = xtermTerminal(80, 24);
      const replies = [];
      term.onData((d) => replies.push(d));
      await term.binding.install({ meta: snapshot.meta, payload: snapshot.payload }, { cols: 80, rows: 24 });
      for (const e of events.slice(cut)) term.binding.apply(e);
      await term.binding.drain();
      // Control: the same tail into an unbound terminal does reply.
      const raw = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
      const rawReplies = [];
      raw.onData((d) => rawReplies.push(d));
      for (const e of events.slice(cut)) await writeAsync(raw, e.bytes);
      // The control only shows the tail holds queries this terminal would answer.
      const ok = replies.length === 0;
      if (!ok) failed += 1;
      if (rawReplies.length > 0) exercised += 1;
      say({ summary: `${ok ? "pass" : "FAIL"} replies cut ${cut}: bound client ${replies.length} replies, unbound control ${rawReplies.length}` });
      term.dispose();
      raw.dispose();
      model.close();
    }
    return { ok: failed === 0 && exercised > 0, failed, exercised };
  },

  async bench(say) {
    // KAI-007 SC12 / M3-C13: serialize plus install into a real client at 200 by
    // 2,000, n runs. Timing evidence counts only inside the quiet-state
    // preflight (conformance/terminal/README.md); a busy machine is a smoke run.
    const n = Number(process.env.KAI007_BENCH_N ?? 300);
    const names = (process.env.KAI007_BENCH_WORKLOADS ?? "colored-log,truecolor-grid").split(",");
    const pct = (values, p) => {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
    };
    const report = {};
    for (const name of names) {
      const model = openModel(createHeadlessAdapter({ contentSerializer: serializer }), COLS, ROWS);
      for (const e of WORKLOADS[name]()) await model.apply(e);
      const serialize = [];
      const install = [];
      const total = [];
      let bytes = 0;
      for (let i = 0; i < n; i++) {
        const t0 = performance.now();
        const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
        const t1 = performance.now();
        const term = xtermTerminal(COLS, ROWS);
        const t2 = performance.now();
        await term.binding.install({ meta: snapshot.meta, payload: snapshot.payload }, { cols: COLS, rows: ROWS });
        const t3 = performance.now();
        serialize.push(t1 - t0);
        install.push(t3 - t2);
        total.push(t1 - t0 + (t3 - t2));
        bytes = snapshot.meta.bytes;
        term.dispose();
      }
      model.close();
      const row = (values) => ({ p50: +pct(values, 50).toFixed(2), p95: +pct(values, 95).toFixed(2), max: +Math.max(...values).toFixed(2) });
      report[name] = { n, snapshot_bytes: bytes, serialize_ms: row(serialize), install_ms: row(install), total_ms: row(total), within_500ms_p95: pct(total, 95) <= 500 };
      say({ summary: `bench ${name}: n=${n}, ${bytes} bytes, serialize p95 ${report[name].serialize_ms.p95} ms, install p95 ${report[name].install_ms.p95} ms, total p95 ${report[name].total_ms.p95} ms`, bench: report[name] });
    }
    return { ok: true, report, serializer, cols: COLS, rows: ROWS };
  },

  async parity(say) {
    // SC3: sampled cuts across the corpus restore into real xterm; each is
    // compared with the model, with a headless restore of the same snapshot,
    // and (continuation) with an uninterrupted real xterm.
    const results = [];
    for (const entry of readIndex().fixtures) {
      if (entry.kind === "generated") continue;
      const result = await sweepFixture(entry, {
        serializer,
        restore: xtermRestore,
        makeReference: xtermReference,
        parityRestore: headlessRestore,
        boundaryLimit: 12,
        forcedPerCategory: 3,
        continuationLimit: 10,
      });
      results.push(result);
      say({ summary: summarize(result), result });
    }
    const failures = results.reduce((n, r) => n + r.static_failures + r.continuation_failures + r.unfaithful + r.parity_failures, 0);
    const cuts = results.reduce((n, r) => n + r.cuts, 0);
    const parity = results.reduce((n, r) => n + r.parity, 0);
    say({ summary: `parity TOTAL: ${results.length} fixtures, ${cuts} cuts in real xterm, ${parity} headless-vs-xterm parity checks, ${failures} failures (serializer ${serializer})` });
    return { ok: failures === 0, failures, cuts, parity };
  },
};

export async function run(job, say) {
  const names = job === "all" ? ["mutation", "tracked", "mouse", "sync", "replies", "parity"] : [job];
  const outcome = {};
  for (const name of names) {
    if (!JOBS[name]) throw new Error(`unknown job ${name}`);
    const result = await JOBS[name](say);
    outcome[name] = result;
  }
  const ok = Object.values(outcome).every((r) => r.ok);
  return { ok, outcome };
}
