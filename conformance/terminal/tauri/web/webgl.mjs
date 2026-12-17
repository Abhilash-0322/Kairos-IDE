// KAI-082 job 2 (KAI-073 risk 2): @xterm/addon-webgl 0.19.0 on WKWebView.
//
// Phase "visible": 30 panes, WebGL loaded on the visible ones only (the rest
// are hidden, like background dock tabs, and keep the DOM renderer). Every
// visible WebGL pane must draw non-blank pixels. Then each visible pane's
// context is lost on purpose (WEBGL_lose_context). The addon fires
// onContextLoss, the pane disposes it as the product will, and xterm must fall
// back to its DOM renderer: old and newly written text appear in DOM rows.
//
// Phase "stress": WebGL on all 30 panes at once. WebKit may evict contexts
// past its cap; every evicted pane must still fall back to DOM, and no pane
// may end blank. The eviction count is recorded, not judged.
import "@xterm/xterm/css/xterm.css";
import { Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frames = (n = 2) => new Promise((r) => { const step = (k) => (k === 0 ? r() : requestAnimationFrame(() => step(k - 1))); step(n); });
const write = (term, text) => new Promise((r) => term.write(text, r));
// The addon waits 3 s for a restore before it fires onContextLoss.
const LOSS_WAIT_MS = 6000;

function makePane(grid, index, hidden) {
  const host = document.createElement("div");
  host.className = hidden ? "pane hidden-pane" : "pane";
  grid.appendChild(host);
  const term = new Terminal({ cols: 34, rows: 9, allowProposedApi: true });
  term.open(host);
  return { index, host, term, hidden, webgl: null, canvas: null, lostEvents: 0, contextLoss: 0, fellBack: false };
}

function attachWebgl(pane) {
  const addon = new WebglAddon(true);
  addon.onContextLoss(() => {
    pane.contextLoss += 1;
    addon.dispose();
    pane.webgl = null;
    pane.fellBack = true;
  });
  const before = new Set(pane.host.querySelectorAll("canvas"));
  pane.term.loadAddon(addon);
  pane.webgl = addon;
  // The addon's own canvas is the one it added; probing others with
  // getContext("webgl2") could create a context as a side effect.
  pane.canvas = [...pane.host.querySelectorAll("canvas")].find((c) => !before.has(c)) ?? null;
  const canvas = pane.canvas;
  canvas?.addEventListener("webglcontextlost", () => { pane.lostEvents += 1; });
}

function webglCanvas(pane) {
  return pane.canvas && pane.canvas.isConnected ? pane.canvas : null;
}

/** Non-background pixels in the pane's WebGL canvas (preserveDrawingBuffer is on). */
function litPixels(pane) {
  const canvas = webglCanvas(pane);
  if (!canvas || canvas.width === 0) return 0;
  const probe = document.createElement("canvas");
  probe.width = 340;
  probe.height = 160;
  const ctx = probe.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, probe.width, probe.height);
  const data = ctx.getImageData(0, 0, probe.width, probe.height).data;
  let lit = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] > 96) lit += 1;
  return lit;
}

const domText = (pane) => pane.host.querySelector(".xterm-rows")?.textContent ?? "";

function renderer(pane) {
  if (webglCanvas(pane)) return "webgl";
  return pane.host.querySelector(".xterm-rows") ? "dom" : "none";
}

async function loseContexts(panes) {
  for (const pane of panes) {
    const gl = webglCanvas(pane)?.getContext("webgl2");
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  }
  await sleep(LOSS_WAIT_MS);
  await frames(3);
}

async function checkFallback(pane, say, phase) {
  const before = `P${String(pane.index).padStart(2, "0")}-MARK`;
  const after = `P${String(pane.index).padStart(2, "0")}-AFTER`;
  await write(pane.term, `\r\n${after}`);
  await frames(3);
  const text = domText(pane);
  const ok = pane.contextLoss === 1 && pane.fellBack && renderer(pane) === "dom" && text.includes(before) && text.includes(after);
  if (!ok) {
    say({ summary: `FAIL webgl ${phase} pane ${pane.index}: contextLoss ${pane.contextLoss}, renderer ${renderer(pane)}, dom has mark ${text.includes(before)}, dom has after ${text.includes(after)}` });
  }
  return ok;
}

export async function runWebgl(params, say) {
  const total = params.panes ?? 30;
  const visibleCount = params.visible ?? 8;
  const grid = document.createElement("div");
  grid.className = "grid";
  document.getElementById("hosts").appendChild(grid);
  const outcome = { ok: true, failed: 0 };
  const fail = () => { outcome.ok = false; outcome.failed += 1; };

  // Phase "visible".
  const panes = Array.from({ length: total }, (_, i) => makePane(grid, i, i >= visibleCount));
  for (const pane of panes) {
    if (!pane.hidden) attachWebgl(pane);
    await write(pane.term, `\x1b[1;3${(pane.index % 7) + 1}mP${String(pane.index).padStart(2, "0")}-MARK\x1b[0m ${"#".repeat(20)}`);
  }
  await frames(4);
  const visible = panes.filter((p) => !p.hidden);
  const drawn = visible.map((p) => ({ index: p.index, renderer: renderer(p), lit: litPixels(p) }));
  const blank = drawn.filter((d) => d.renderer !== "webgl" || d.lit === 0);
  const hiddenDom = panes.filter((p) => p.hidden).every((p) => renderer(p) === "dom");
  if (blank.length > 0 || !hiddenDom) fail();
  say({ summary: `${blank.length === 0 && hiddenDom ? "pass" : "FAIL"} webgl visible: ${visible.length} panes on WebGL, ${blank.length} blank or not WebGL, ${total - visible.length} hidden panes on DOM: ${hiddenDom}`, drawn });

  await loseContexts(visible);
  let fellBack = 0;
  for (const pane of visible) if (await checkFallback(pane, say, "visible")) fellBack += 1;
  if (fellBack !== visible.length) fail();
  say({ summary: `${fellBack === visible.length ? "pass" : "FAIL"} webgl forced context loss: ${fellBack} of ${visible.length} visible panes fell back to DOM with old and new text`, lost_events: visible.map((p) => p.lostEvents) });
  for (const pane of panes) pane.term.dispose();
  grid.replaceChildren();

  // Phase "stress": WebGL on every pane at once.
  const stress = Array.from({ length: total }, (_, i) => makePane(grid, i, false));
  for (const pane of stress) {
    attachWebgl(pane);
    await write(pane.term, `\x1b[1;3${(pane.index % 7) + 1}mP${String(pane.index).padStart(2, "0")}-MARK\x1b[0m ${"#".repeat(20)}`);
    await frames(1);
  }
  await sleep(LOSS_WAIT_MS);
  await frames(4);
  const evicted = stress.filter((p) => p.contextLoss > 0);
  let evictedOk = 0;
  for (const pane of evicted) if (await checkFallback(pane, say, "stress")) evictedOk += 1;
  const live = stress.filter((p) => p.contextLoss === 0);
  const liveBlank = live.filter((p) => renderer(p) !== "webgl" || litPixels(p) === 0).map((p) => p.index);
  const stressOk = evictedOk === evicted.length && liveBlank.length === 0;
  if (!stressOk) fail();
  say({
    summary: `${stressOk ? "pass" : "FAIL"} webgl stress: ${total} panes on WebGL at once, ${live.length} kept WebGL (${liveBlank.length} blank), ${evicted.length} evicted by the engine, ${evictedOk} of those fell back to DOM`,
    stress: { total, live: live.length, evicted: evicted.map((p) => p.index), live_blank: liveBlank },
  });
  for (const pane of stress) pane.term.dispose();
  return outcome;
}
