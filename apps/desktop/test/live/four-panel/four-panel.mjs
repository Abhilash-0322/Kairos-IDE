// The four-panel move test: F1's release gate (master plan §1.1 F1, M14 gate,
// outline 3.3; KAI-119). A live agent terminal, an editor holding an unsaved
// draft, a rendered plan, and the preview are moved, resized, hidden,
// restored, and reopened, then the page reloads. After every step:
//
//   no agent restart        the session keeps its runtime_epoch and state, its
//                           output sequence only grows, and the app sent no
//                           session.create, session.terminate, or resume
//   no lost draft           the draft store holds the typed text, and the
//                           editor shows it whenever it is on screen
//   no stale dimensions     a visible terminal's grid equals what its box fits,
//                           and the daemon's PTY has the same size; a hidden
//                           terminal never resizes the PTY (no 2x1 collapse)
//   no layout loss          every expected panel is open, the saved layout
//                           names them, and a reload restores the same groups
//
// Also M15 section 5.2: a visible terminal draws with WebGL when the page has
// WebGL2, and a hidden one has released it.
//
// The real renderer (React, Dockview, xterm, CodeMirror) runs in headless
// Chrome against the in-memory demo daemon (test/live/demo). The daemon lives
// in the page, so agent identity is checked up to the reload; the reload step
// checks layout and draft restore. Run directly or through
// test/four-panel-move.test.mjs:
//
//   node apps/desktop/test/live/four-panel/four-panel.mjs [--out report.json]
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startChrome } from "./chrome.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "../../..");
const WIDTH = 1440;
const HEIGHT = 900;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Page-side helpers, installed once per page load. Everything returns JSON. */
const PAGE_HELPERS = String.raw`
window.__fp = (() => {
  const api = () => window.__kairosDockview;
  const wb = () => window.__kairosWorkbench;
  const demo = () => window.__kairosDemo;
  const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const panelOf = (id) => api().getPanel(id);
  const groupIdOf = (id) => panelOf(id)?.group?.id ?? null;
  const contentEl = (id) => panelOf(id)?.view?.content?.element ?? null;
  return {
    ready: () => api() !== undefined && wb() !== undefined && demo() !== undefined,
    frame,
    webgl2: () => { try { return document.createElement("canvas").getContext("webgl2") !== null; } catch { return false; } },
    panels: () => api().panels.map((p) => ({ id: p.id, kind: p.params?.kind ?? null, group: p.group.id, visible: p.api.isVisible, active: p.api.isActive })),
    groups: () => api().groups.map((g) => ({ id: g.id, panels: g.panels.map((p) => p.id), width: g.api.width, height: g.api.height })),
    move: (id, targetId, position) => { panelOf(id).api.moveTo({ group: panelOf(targetId).group, position }); },
    activate: (id) => panelOf(id).api.setActive(),
    sizeGroupOf: (id, size) => panelOf(id).group.api.setSize(size),
    maximizeGroupOf: (id) => panelOf(id).group.api.maximize(),
    exitMaximized: () => api().exitMaximizedGroup(),
    close: (id) => wb().closePanel(id),
    open: (spec) => {
      const c = wb();
      if (spec.kind === "agent") c.openAgent(spec.agentId);
      else if (spec.kind === "editor") c.openEditor(spec.root, spec.path);
      else if (spec.kind === "document") c.openDocument(spec.root, spec.path);
      // No preview intent exists yet (M19 canvas is a placeholder): add it the way the Prototype template does.
      else if (spec.kind === "preview" || spec.kind === "raw") api().addPanel({ id: spec.id, component: spec.component, params: spec.params, title: spec.title, renderer: "onlyWhenVisible" });
    },
    flush: () => wb().flush(),
    savedLayout: () => { try { return JSON.parse(localStorage.getItem("kairos.workbench.layout:main") ?? "null"); } catch { return null; } },
    drafts: () => {
      const out = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key !== null && key.startsWith("kairos.draft.v1|")) { try { out.push({ key, text: JSON.parse(localStorage.getItem(key)).text }); } catch { out.push({ key, text: null }); } }
      }
      return out;
    },
    /** The editor's draft offer (KAI-091 lane 5): click Restore; true when the banner was there. */
    restoreDraft: (id) => {
      const button = [...(contentEl(id)?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === "Restore");
      if (button === undefined) return false;
      button.click();
      return true;
    },
    editorText: (id) => contentEl(id)?.querySelector(".cm-content")?.textContent ?? null,
    focusEditor: (id) => { const el = contentEl(id)?.querySelector(".cm-content"); if (!el) return false; el.focus(); return document.activeElement === el || el.contains(document.activeElement); },
    markPreview: (id, mark) => { const el = contentEl(id)?.firstElementChild; if (!el) return false; el.dataset.fourPanelMark = mark; return true; },
    previewMark: (id) => contentEl(id)?.firstElementChild?.dataset?.fourPanelMark ?? null,
    previewKind: (id) => panelOf(id)?.params ?? null,
    terminal: (sessionId) => window.__kairosTerminalProbes?.get(sessionId)?.read() ?? null,
    session: (sessionId) => demo().daemon.sessionView(sessionId),
    counts: () => demo().daemon.requestCounts(),
    agentRuntime: async (agentId) => (await demo().bridge.ksp.call("agent.get", { agent_id: agentId })).agent.runtime,
  };
})();
true`;

/** Request types that would start, stop, or replace an agent runtime. */
const RESTART_TYPES = /^(session\.(create|terminate|resume|relaunch)|agent\.(resume|relaunch|launch))$/;

export async function runFourPanel({ log = () => {}, outPath = null } = {}) {
  const report = { started_at: new Date().toISOString(), steps: [], failures: [], webgl2: null, preview: null };
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: join(appRoot, "test/live/demo/vite.demo.config.mjs"),
    cacheDir: join(appRoot, "node_modules/.vite-four-panel"),
    define: { "import.meta.env.VITE_KAIROS_PROBE": JSON.stringify("1") },
    server: { port: 0, strictPort: false, hmr: false },
    logLevel: "warn",
  });
  let chrome;
  let tab;
  try {
    await server.listen();
    const base = server.resolvedUrls.local[0];
    chrome = await startChrome({ width: WIDTH, height: HEIGHT });
    tab = await chrome.openPage();
    const { page, evaluate } = tab;
    await page("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    const fp = (call) => evaluate(`window.__fp.${call}`);
    const until = async (what, check, ms = 15_000) => {
      const end = Date.now() + ms;
      let last;
      for (;;) {
        try { last = await check(); if (last) return last; } catch (error) { last = error.message; }
        if (Date.now() > end) throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
        await sleep(100);
      }
    };
    const load = async (query) => {
      await page("Page.navigate", { url: `${base}test/live/demo/index.html${query}` });
      await until("the workbench probe", () => evaluate(`typeof window.__kairosDockview === "object" && typeof window.__kairosWorkbench === "object" && typeof window.__kairosDemo === "object"`), 30_000);
      await evaluate(PAGE_HELPERS);
    };

    // ------------------------------------------------------------ setup
    await load("?fresh=1&agent=working");
    const ids = await evaluate("window.__kairosDemo.ids");
    const agentId = ids.agents.working;
    const taskRoot = { kind: "task", task_id: ids.tasks.workbench };
    report.webgl2 = await fp("webgl2()");
    // Prototype mode: preview + workspace files + agent terminal (M14 decision B). Mockups
    // (HTML) stay beside the canvas; a non-HTML file now switches to Review by design, so the
    // plan document is added the way the preview is — directly, without the routing intents.
    await evaluate(`window.__kairosWorkbench.setMode("prototype")`);
    await evaluate(`window.__kairosWorkbench.openAgent(${JSON.stringify(agentId)})`);
    const runtime = await until("the agent's runtime", () => fp(`agentRuntime(${JSON.stringify(agentId)})`));
    const sessionId = runtime.session_id;
    const P = {
      terminal: `agent:${agentId}`,
      editor: `editor:task:${taskRoot.task_id}:mockup.html`,
      plan: `document:task:${taskRoot.task_id}:plan.md`,
      preview: "placeholder:preview",
    };
    await evaluate(`window.__kairosWorkbench.openEditor(${JSON.stringify(taskRoot)}, "mockup.html")`);
    await fp(`open(${JSON.stringify({ kind: "raw", id: P.plan, component: "document", params: { kind: "document", root: taskRoot, path: "plan.md" }, title: "plan.md" })})`);
    await until("all four panels", async () => {
      const open = new Set((await fp("panels()")).map((p) => p.id));
      return Object.values(P).every((id) => open.has(id));
    });
    // One group each, so all four are on screen at once.
    await fp(`move(${JSON.stringify(P.editor)}, ${JSON.stringify(P.terminal)}, "bottom")`);
    await fp(`move(${JSON.stringify(P.plan)}, ${JSON.stringify(P.preview)}, "bottom")`);
    await fp("frame()");
    const previewParams = await fp(`previewKind(${JSON.stringify(P.preview)})`);
    report.preview = previewParams;
    await until("the terminal's lease and first frame", async () => { const t = await fp(`terminal(${JSON.stringify(sessionId)})`); return t?.ready && t?.leaseHeld ? t : null; });
    await until("the editor", () => fp(`editorText(${JSON.stringify(P.editor)})`));

    // The unsaved draft: typed through the real input path.
    const marker = `FOUR-PANEL-DRAFT-${Date.now().toString(36)}`;
    await until("editor focus", () => fp(`focusEditor(${JSON.stringify(P.editor)})`));
    await page("Input.insertText", { text: marker });
    await until("the draft to reach the draft store", async () => (await fp("drafts()")).some((d) => d.text?.includes(marker)), 10_000);
    await fp(`markPreview(${JSON.stringify(P.preview)}, "kept")`);

    const baseline = {
      session: await fp(`session(${JSON.stringify(sessionId)})`),
      counts: await fp("counts()"),
    };
    report.baseline = { session_id: sessionId, runtime_epoch: baseline.session.runtime_epoch, panels: P };
    const restarts = (counts) => Object.fromEntries(Object.entries(counts).filter(([type, n]) => RESTART_TYPES.test(type) && n !== (baseline.counts[type] ?? 0)));
    let lastSeq = baseline.session.head_seq;

    /** Checks every invariant; returns the failures (empty when the step passed). */
    const check = async (step, opts = {}) => {
      const failures = [];
      const expect = opts.panels ?? Object.values(P);
      // Settle: Dockview layout, the 100 ms resize debounce, and the daemon's round trip.
      await fp("frame()");
      let term = null;
      let session = null;
      const deadline = Date.now() + 3_000;
      for (;;) {
        term = await fp(`terminal(${JSON.stringify(sessionId)})`);
        session = await fp(`session(${JSON.stringify(sessionId)})`);
        const visible = term !== null && term.fits !== null;
        const dimsFresh = !visible || !term.leaseHeld || !term.ready
          || (term.cols === term.fits.cols && term.rows === term.fits.rows && session?.cols === term.cols && session?.rows === term.rows);
        // The renderer settles too: a WebGL attach waits on a dynamic import.
        const rendererSettled = term === null || !report.webgl2 || term.renderer?.reason !== "loading" && (term.fits === null) === (term.renderer?.mode !== "webgl");
        const fresh = dimsFresh && rendererSettled;
        if (fresh || Date.now() > deadline) break;
        await sleep(100);
      }
      const panels = await fp("panels()");
      const byId = new Map(panels.map((p) => [p.id, p]));
      // No layout loss.
      for (const id of expect) if (!byId.has(id)) failures.push(`layout: ${id} is not open`);
      // No agent restart (up to a reload, which resets the in-page daemon).
      if (!opts.afterReload) {
        if (session === null) failures.push("agent: the session is gone");
        else {
          if (session.runtime_epoch !== baseline.session.runtime_epoch) failures.push(`agent: runtime_epoch ${baseline.session.runtime_epoch} -> ${session.runtime_epoch}`);
          if (session.state !== baseline.session.state) failures.push(`agent: state ${baseline.session.state} -> ${session.state}`);
          if (session.head_seq < lastSeq) failures.push(`agent: output sequence went back (${lastSeq} -> ${session.head_seq})`);
          lastSeq = session.head_seq;
        }
        const extra = restarts(await fp("counts()"));
        if (Object.keys(extra).length > 0) failures.push(`agent: restart requests sent ${JSON.stringify(extra)}`);
      }
      // No lost draft.
      const drafts = await fp("drafts()");
      if (!drafts.some((d) => d.text?.includes(marker))) failures.push("draft: the draft store lost the typed text");
      const editor = byId.get(P.editor);
      let draftOffer = false;
      if (editor?.visible) {
        let text = await until("the editor text", () => fp(`editorText(${JSON.stringify(P.editor)})`), 5_000).catch(() => null);
        if (text !== null && !text.includes(marker)) {
          // A reopened editor offers the stored draft instead of applying it unasked; taking the offer must bring the text back.
          draftOffer = await until("the draft offer", () => fp(`restoreDraft(${JSON.stringify(P.editor)})`), 5_000).catch(() => false);
          if (draftOffer) text = await until("the restored draft", async () => { const t = await fp(`editorText(${JSON.stringify(P.editor)})`); return t?.includes(marker) ? t : null; }, 5_000).catch(() => text);
        }
        if (text === null || !text.includes(marker)) failures.push(`draft: the editor shows ${JSON.stringify(text?.slice(0, 80))}${draftOffer ? " after Restore" : ""}`);
      }
      // No stale terminal dimensions.
      const terminalPanel = byId.get(P.terminal);
      if (terminalPanel?.visible) {
        if (term === null) failures.push("terminal: the visible agent panel has no terminal view");
        else if (!term.ready) failures.push("terminal: not attached");
        else if (term.fits === null) {
          // Squeezed to no rows (a short group under the pane header): the PTY keeps its last size.
          if (session !== null && (session.cols < 10 || session.rows < 3)) failures.push(`terminal: a zero-size view collapsed the PTY to ${session.cols}x${session.rows}`);
          if (term.renderer?.mode === "webgl") failures.push("renderer: a zero-size terminal still holds WebGL");
        } else {
          if (term.cols !== term.fits.cols || term.rows !== term.fits.rows) failures.push(`terminal: grid ${term.cols}x${term.rows}, box fits ${term.fits.cols}x${term.fits.rows}`);
          if (term.leaseHeld && !opts.afterReload && (session?.cols !== term.cols || session?.rows !== term.rows)) failures.push(`terminal: PTY ${session?.cols}x${session?.rows}, view ${term.cols}x${term.rows}`);
          if (report.webgl2 && term.renderer?.mode !== "webgl") failures.push(`renderer: visible terminal on ${JSON.stringify(term.renderer)}`);
        }
      } else if (terminalPanel !== undefined && term !== null) {
        if (term.renderer?.mode === "webgl") failures.push("renderer: hidden terminal still holds WebGL");
        if (session !== null && (session.cols < 10 || session.rows < 3)) failures.push(`terminal: hidden view collapsed the PTY to ${session.cols}x${session.rows}`);
      }
      // The saved layout names every open panel.
      await fp("flush()");
      const saved = JSON.stringify(await fp("savedLayout()") ?? "");
      for (const id of expect) if (!saved.includes(JSON.stringify(id))) failures.push(`layout: the saved layout lacks ${id}`);
      const entry = {
        step, ok: failures.length === 0, failures,
        terminal: term === null ? null : { cols: term.cols, rows: term.rows, fits: term.fits, renderer: term.renderer, visible: terminalPanel?.visible ?? false },
        pty: session === null ? null : { cols: session.cols, rows: session.rows, runtime_epoch: session.runtime_epoch, head_seq: session.head_seq },
        groups: (await fp("groups()")).map((g) => ({ panels: g.panels, width: g.width, height: g.height })),
        ...(draftOffer ? { draft_offer: "restored through the editor's Restore button" } : {}),
      };
      report.steps.push(entry);
      for (const failure of failures) report.failures.push(`${step}: ${failure}`);
      log(`${entry.ok ? "ok  " : "FAIL"} ${step}${failures.length > 0 ? `: ${failures.join("; ")}` : ""}`);
      return entry;
    };
    const q = JSON.stringify;

    await check("setup: four panels in four groups");

    // ------------------------------------------------------------ move
    await fp(`move(${q(P.terminal)}, ${q(P.plan)}, "right")`);
    await check("move: terminal beside the plan");
    await fp(`move(${q(P.editor)}, ${q(P.preview)}, "left")`);
    await check("move: editor left of the preview");
    await fp(`move(${q(P.plan)}, ${q(P.terminal)}, "top")`);
    await check("move: plan above the terminal");
    await fp(`move(${q(P.preview)}, ${q(P.editor)}, "bottom")`);
    await check("move: preview under the editor");

    // ------------------------------------------------------------ resize
    await fp(`sizeGroupOf(${q(P.terminal)}, { width: 420 })`);
    await check("resize: terminal group narrowed");
    await fp(`sizeGroupOf(${q(P.terminal)}, { height: 260 })`);
    await check("resize: terminal group shortened");
    await page("Emulation.setDeviceMetricsOverride", { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false });
    await check("resize: window 1100x700");
    await page("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    await check("resize: window back to 1440x900");

    // ------------------------------------------------------------ hide
    // The terminal becomes a background tab of the editor's group, then the
    // preview's group is maximized over everything.
    await fp(`move(${q(P.terminal)}, ${q(P.editor)}, "center")`);
    await fp(`activate(${q(P.editor)})`);
    await check("hide: terminal behind the editor's tab");
    await fp(`maximizeGroupOf(${q(P.preview)})`);
    await check("hide: preview maximized over the rest");

    // ------------------------------------------------------------ restore
    await fp("exitMaximized()");
    await check("restore: maximize undone");
    await fp(`activate(${q(P.terminal)})`);
    await check("restore: terminal tab shown again");
    await fp(`move(${q(P.terminal)}, ${q(P.plan)}, "right")`);
    await check("restore: terminal back in its own group");
    if ((await fp(`previewMark(${q(P.preview)})`)) !== "kept") report.failures.push("preview: its content remounted while it stayed open");

    // ------------------------------------------------------------ reopen
    const specs = {
      terminal: { kind: "agent", agentId },
      editor: { kind: "editor", root: taskRoot, path: "mockup.html" },
      plan: { kind: "raw", id: P.plan, component: "document", params: { kind: "document", root: taskRoot, path: "plan.md" }, title: "plan.md" },
      preview: { kind: "preview", id: P.preview, component: previewParams?.kind ?? "placeholder", params: previewParams ?? { kind: "placeholder", slot: "preview" }, title: "Preview" },
    };
    for (const name of ["terminal", "editor", "plan", "preview"]) {
      await fp(`close(${q(P[name])})`);
      await check(`reopen: ${name} closed`, { panels: Object.values(P).filter((id) => id !== P[name]) });
      await fp(`open(${q(specs[name])})`);
      await until(`${name} to reopen`, async () => (await fp("panels()")).some((p) => p.id === P[name]));
      if (name === "terminal") await until("the reopened terminal", async () => { const t = await fp(`terminal(${q(sessionId)})`); return t?.ready && t?.leaseHeld ? t : null; });
      await check(`reopen: ${name} reopened`);
    }

    // ------------------------------------------------------------ reload
    const before = (await fp("groups()")).map((g) => [...g.panels].sort()).sort((a, b) => a.join().localeCompare(b.join()));
    await fp("flush()");
    await load("?agent=working");
    await until("the restored panels", async () => {
      const open = new Set((await fp("panels()")).map((p) => p.id));
      return Object.values(P).every((id) => open.has(id));
    }, 20_000);
    const after = (await fp("groups()")).map((g) => [...g.panels].sort()).sort((a, b) => a.join().localeCompare(b.join()));
    if (JSON.stringify(before) !== JSON.stringify(after)) report.failures.push(`reload: groups ${JSON.stringify(before)} became ${JSON.stringify(after)}`);
    const reloadRuntime = await until("the agent's runtime after reload", () => fp(`agentRuntime(${q(agentId)})`));
    if (reloadRuntime.session_id !== sessionId) report.failures.push("reload: the demo daemon gave the agent another session");
    await fp(`activate(${q(P.editor)})`);
    await until("the terminal after reload", async () => { const t = await fp(`terminal(${q(sessionId)})`); return t?.ready ? t : null; }, 20_000).catch(() => null);
    await check("reload: layout and draft restored", { afterReload: true });

    report.exceptions = tab.exceptions;
    report.console_errors = tab.errors;
    if (tab.exceptions.length > 0) report.failures.push(`page threw: ${tab.exceptions[0].split("\n")[0]}`);
  } catch (error) {
    report.failures.push(`driver: ${error.message}`);
  } finally {
    await tab?.close();
    await chrome?.close();
    await server.close();
    report.finished_at = new Date().toISOString();
    report.ok = report.failures.length === 0;
    if (outPath !== null) writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  return report;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  const report = await runFourPanel({ log: (line) => console.log(`four-panel: ${line}`), outPath: values.out === undefined ? null : resolve(values.out) });
  console.log(`four-panel: ${report.ok ? "PASS" : "FAIL"} (${report.steps.length} steps, ${report.failures.length} failures, WebGL2 ${report.webgl2})`);
  for (const failure of report.failures) console.log(`four-panel:   ${failure}`);
  process.exitCode = report.ok ? 0 : 1;
}
