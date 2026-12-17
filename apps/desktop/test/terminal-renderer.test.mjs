// KAI-119, outline 3.2 (M15 section 5.2): WebGL on visible terminals only,
// released on hide, DOM fallback on context loss or a failed activation, the
// force-DOM setting, and a shared cap on live contexts. Fake addons stand in
// for @xterm/addon-webgl; xterm returns to its DOM renderer when the addon is
// disposed, so "disposed" is what releases the GPU context.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ContextBudget, TerminalRenderer, WEBGL_CONTEXT_CAP, FORCE_DOM_KEY, onForceDomChange, readForceDom, resetWebglSupportForTests, writeForceDom,
} from "../dist/renderer/terminal-renderer.js";

const turn = () => new Promise((resolve) => setImmediate(resolve));

class FakeAddon {
  disposed = 0;
  lossListeners = [];
  onContextLoss(listener) { this.lossListeners.push(listener); return { dispose: () => { this.lossListeners = this.lossListeners.filter((l) => l !== listener); } }; }
  dispose() { this.disposed += 1; }
  loseContext() { for (const l of [...this.lossListeners]) l(); }
}

function fixture(opts = {}) {
  const addons = [];
  const loaded = [];
  const states = [];
  const terminal = { loadAddon: (addon) => { if (opts.loadThrows) throw new Error("WebGL2 not supported"); loaded.push(addon); } };
  const budget = opts.budget ?? new ContextBudget(opts.cap ?? WEBGL_CONTEXT_CAP);
  let gate = null;
  const renderer = new TerminalRenderer({
    terminal, budget, forceDom: opts.forceDom ?? false,
    createAddon: () => {
      const addon = new FakeAddon();
      addons.push(addon);
      if (opts.slow) return new Promise((resolve) => { gate = () => resolve(addon); });
      return addon;
    },
    onChange: (state) => states.push(state),
    onError: () => {},
  });
  return { renderer, addons, loaded, states, budget, release: () => gate?.() };
}

test("a visible terminal gets WebGL; hiding it disposes the addon and frees the context", async (t) => {
  resetWebglSupportForTests();
  const f = fixture();
  assert.deepEqual(f.renderer.state, { mode: "dom", reason: "hidden" }, "nothing loads before the view is on screen");
  f.renderer.setVisible(true);
  await turn();
  assert.deepEqual(f.renderer.state, { mode: "webgl", reason: "visible" });
  assert.equal(f.loaded.length, 1);
  assert.equal(f.budget.used, 1);
  f.renderer.setVisible(false);
  assert.deepEqual(f.renderer.state, { mode: "dom", reason: "hidden" });
  assert.equal(f.addons[0].disposed, 1, "hide disposes the addon (xterm goes back to its DOM renderer)");
  assert.equal(f.budget.used, 0);
  f.renderer.setVisible(true);
  await turn();
  assert.equal(f.loaded.length, 2, "showing again attaches a fresh addon");
  assert.deepEqual(f.renderer.state, { mode: "webgl", reason: "visible" });
  f.renderer.dispose();
  assert.equal(f.addons[1].disposed, 1);
  assert.equal(f.budget.used, 0);
  t.diagnostic(JSON.stringify(f.states));
});

test("context loss drops to the DOM renderer for the rest of the view's life", async () => {
  resetWebglSupportForTests();
  const f = fixture();
  f.renderer.setVisible(true);
  await turn();
  f.addons[0].loseContext();
  assert.deepEqual(f.renderer.state, { mode: "dom", reason: "context-lost" });
  assert.equal(f.addons[0].disposed, 1);
  assert.equal(f.budget.used, 0);
  f.renderer.setVisible(false);
  f.renderer.setVisible(true);
  await turn();
  assert.equal(f.loaded.length, 1, "no second addon after a loss");
  assert.deepEqual(f.renderer.state, { mode: "dom", reason: "context-lost" });
});

test("an activation that throws marks WebGL unsupported, and later terminals skip it", async () => {
  resetWebglSupportForTests();
  const broken = fixture({ loadThrows: true });
  broken.renderer.setVisible(true);
  await turn();
  assert.deepEqual(broken.renderer.state, { mode: "dom", reason: "unsupported" });
  assert.equal(broken.addons[0].disposed, 1, "the half-loaded addon is disposed");
  assert.equal(broken.budget.used, 0);
  const next = fixture();
  next.renderer.setVisible(true);
  await turn();
  assert.equal(next.addons.length, 0, "no addon is even created");
  assert.deepEqual(next.renderer.state, { mode: "dom", reason: "unsupported" });
  resetWebglSupportForTests();
});

test("force-DOM keeps the DOM renderer and switching it back attaches WebGL", async () => {
  resetWebglSupportForTests();
  const f = fixture({ forceDom: true });
  f.renderer.setVisible(true);
  await turn();
  assert.deepEqual(f.renderer.state, { mode: "dom", reason: "forced-dom" });
  assert.equal(f.addons.length, 0);
  f.renderer.setForceDom(false);
  await turn();
  assert.deepEqual(f.renderer.state, { mode: "webgl", reason: "visible" });
  f.renderer.setForceDom(true);
  assert.deepEqual(f.renderer.state, { mode: "dom", reason: "forced-dom" });
  assert.equal(f.addons[0].disposed, 1);
});

test("the force-DOM setting persists per device and notifies live terminals", () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  try {
    const seen = [];
    const watch = onForceDomChange((v) => seen.push(v));
    assert.equal(readForceDom(), false);
    writeForceDom(true);
    assert.equal(store.get(FORCE_DOM_KEY), "1");
    assert.equal(readForceDom(), true);
    writeForceDom(false);
    assert.equal(store.has(FORCE_DOM_KEY), false);
    watch.dispose();
    writeForceDom(true);
    assert.deepEqual(seen, [true, false]);
  } finally {
    delete globalThis.localStorage;
  }
});

test("past the cap a visible terminal waits on DOM and takes the next freed context", async () => {
  resetWebglSupportForTests();
  const budget = new ContextBudget(2);
  const a = fixture({ budget }), b = fixture({ budget }), c = fixture({ budget });
  for (const f of [a, b, c]) f.renderer.setVisible(true);
  await turn();
  assert.equal(budget.used, 2);
  assert.deepEqual(c.renderer.state, { mode: "dom", reason: "budget" });
  a.renderer.setVisible(false);
  await turn();
  assert.deepEqual(c.renderer.state, { mode: "webgl", reason: "visible" }, "the waiter got a's context");
  assert.equal(budget.used, 2);
  // A waiter that hides stops waiting.
  const d = fixture({ budget });
  d.renderer.setVisible(true);
  assert.deepEqual(d.renderer.state, { mode: "dom", reason: "budget" });
  d.renderer.setVisible(false);
  b.renderer.dispose();
  await turn();
  assert.deepEqual(d.renderer.state, { mode: "dom", reason: "hidden" });
  assert.equal(budget.used, 1);
});

test("thirty visible terminals never hold more than the cap", async () => {
  resetWebglSupportForTests();
  const budget = new ContextBudget(WEBGL_CONTEXT_CAP);
  const all = Array.from({ length: 30 }, () => fixture({ budget }));
  for (const f of all) f.renderer.setVisible(true);
  await turn();
  assert.equal(budget.used, WEBGL_CONTEXT_CAP);
  assert.equal(all.filter((f) => f.renderer.state.mode === "webgl").length, WEBGL_CONTEXT_CAP);
  assert.equal(all.filter((f) => f.renderer.state.reason === "budget").length, 30 - WEBGL_CONTEXT_CAP);
  for (const f of all) f.renderer.dispose();
  assert.equal(budget.used, 0);
});

test("an addon that finishes loading after the view hid is disposed, never attached", async () => {
  resetWebglSupportForTests();
  const f = fixture({ slow: true });
  f.renderer.setVisible(true);
  assert.deepEqual(f.renderer.state, { mode: "dom", reason: "loading" });
  f.renderer.setVisible(false);
  f.release();
  await turn();
  assert.equal(f.loaded.length, 0);
  assert.equal(f.addons[0].disposed, 1);
  assert.equal(f.budget.used, 0);
  assert.deepEqual(f.renderer.state, { mode: "dom", reason: "hidden" });
});
