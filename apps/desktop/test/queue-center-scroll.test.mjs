// KAI-168: picking an agent centers its task card in the queue rail, even when
// cards compress or expand while the rail scrolls. A fake rail lays out a
// column of cards whose heights the test changes between animation frames.
import assert from "node:assert/strict";
import { test } from "node:test";
import { centeredScrollTop, followCenter, TALL_CARD_MARGIN, USER_INPUT_EVENTS } from "../dist/renderer/queue/center-scroll.js";

/** A rail 400 px tall at viewport y 100, holding cards stacked with a 10 px gap. */
function fakeRail(heights, { viewTop = 100, view = 400, gap = 10 } = {}) {
  const listeners = new Map();
  const rail = {
    heights: [...heights],
    scrollTop: 0,
    writes: 0,
    clientHeight: view,
    get scrollHeight() { return this.heights.reduce((a, h) => a + h + gap, 0); },
    getBoundingClientRect: () => ({ top: viewTop }),
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    fire: (type) => listeners.get(type)?.(),
    listeners,
    card(index) {
      return {
        getBoundingClientRect: () => {
          const top = rail.heights.slice(0, index).reduce((a, h) => a + h + gap, 0);
          return { top: viewTop + top - rail.scrollTop, height: rail.heights[index] };
        },
      };
    },
    /** The card's middle minus the rail's middle, in px: 0 when centered. */
    offCenter(index) {
      const box = rail.card(index).getBoundingClientRect();
      return box.top + box.height / 2 - (viewTop + view / 2);
    },
  };
  // scrollTop writes clamp and round to whole pixels like a browser's.
  let top = 0;
  Object.defineProperty(rail, "scrollTop", {
    get: () => top,
    set: (v) => { rail.writes += 1; top = Math.round(Math.min(Math.max(0, rail.scrollHeight - view), Math.max(0, v))); },
  });
  return rail;
}

/** Frames 16 ms apart, run by hand; beforeFrame(n) changes the layout. */
function frames(reducedMotion = false) {
  let now = 0;
  let queued = null;
  const env = {
    now: () => now,
    frame: (cb) => { queued = cb; return 1; },
    cancelFrame: () => { queued = null; },
    reducedMotion,
  };
  const run = (max = 1000, beforeFrame = () => {}) => {
    let n = 0;
    while (queued !== null && n < max) {
      beforeFrame(n);
      now += 16;
      const cb = queued;
      queued = null;
      cb();
      n += 1;
    }
    return n;
  };
  return { env, run, pending: () => queued !== null, get now() { return now; } };
}

test("centeredScrollTop puts the card's middle at the rail's middle", () => {
  const rail = fakeRail(Array(20).fill(100));
  const top = centeredScrollTop(rail, rail.card(10));
  rail.scrollTop = top;
  assert.equal(rail.offCenter(10), 0);
});

test("centeredScrollTop clamps at both ends of the scroll range", () => {
  const rail = fakeRail(Array(20).fill(100));
  assert.equal(centeredScrollTop(rail, rail.card(0)), 0);
  assert.equal(centeredScrollTop(rail, rail.card(19)), rail.scrollHeight - rail.clientHeight);
});

test("a card taller than the rail shows its top, not its middle", () => {
  const rail = fakeRail([100, 100, 900, 100, 100]);
  rail.scrollTop = centeredScrollTop(rail, rail.card(2));
  assert.equal(rail.card(2).getBoundingClientRect().top, 100 + TALL_CARD_MARGIN);
});

test("followCenter glides to the centered card and stops once settled", () => {
  const rail = fakeRail(Array(30).fill(120));
  const f = frames();
  followCenter(rail, () => rail.card(20), f.env);
  const ran = f.run();
  assert.ok(Math.abs(rail.offCenter(20)) <= 1, `off center by ${rail.offCenter(20)}`);
  assert.equal(f.pending(), false, "following stopped");
  assert.ok(ran > 3, "it glided over several frames instead of jumping");
  assert.equal(rail.listeners.size, 0, "input listeners removed");
});

test("sub-pixel glide steps never leave the card short of center (browsers round scrollTop)", () => {
  // Found in headless Chrome: steps under a pixel rounded back, and the card stayed 2 px off until maxMs.
  const rail = fakeRail(Array(30).fill(100));
  const f = frames();
  rail.scrollTop = centeredScrollTop(rail, rail.card(15)) - 2;
  followCenter(rail, () => rail.card(15), f.env);
  const ran = f.run();
  assert.equal(rail.offCenter(15), 0);
  assert.ok(ran * 16 < 1000, `settled in ${ran * 16} ms, not at the time cap`);
});

test("cards that compress or expand during the scroll still leave the target centered", () => {
  // The bug: a scroll aimed at the card's starting position ends wrong when
  // cards above it collapse and the card itself expands mid-scroll.
  const rail = fakeRail(Array(30).fill(180));
  const f = frames();
  followCenter(rail, () => rail.card(22), f.env);
  f.run(1000, (n) => {
    if (n === 3) for (let i = 0; i < 22; i += 1) rail.heights[i] = 40; // cards above compress
    if (n === 6) rail.heights[22] = 320; // the picked card expands
    if (n === 9) rail.heights[23] = 400; // a card below expands (no effect on centering)
  });
  assert.ok(Math.abs(rail.offCenter(22)) <= 1, `off center by ${rail.offCenter(22)}`);
  assert.equal(f.pending(), false);
});

test("a layout change after the scroll lands, while still settling, is followed", () => {
  const rail = fakeRail(Array(30).fill(100));
  const f = frames();
  let landedAt = null;
  followCenter(rail, () => rail.card(15), f.env);
  f.run(1000, (n) => {
    if (landedAt === null && Math.abs(rail.offCenter(15)) <= 1) landedAt = n;
    if (landedAt !== null && n === landedAt + 5) for (let i = 0; i < 15; i += 1) rail.heights[i] = 220;
  });
  assert.ok(landedAt !== null);
  assert.ok(Math.abs(rail.offCenter(15)) <= 1, `off center by ${rail.offCenter(15)}`);
});

test("a card that renders a few frames later (a tab switch) is still centered", () => {
  const rail = fakeRail(Array(30).fill(100));
  const f = frames();
  let shown = false;
  followCenter(rail, () => (shown ? rail.card(25) : null), f.env);
  f.run(1000, (n) => { if (n === 4) shown = true; });
  assert.ok(Math.abs(rail.offCenter(25)) <= 1);
});

test("a card that never renders gives up after findMs without scrolling", () => {
  const rail = fakeRail(Array(30).fill(100));
  const f = frames();
  followCenter(rail, () => null, f.env, { findMs: 200, settleMs: 100, maxMs: 1000, tauMs: 70 });
  f.run();
  assert.equal(f.pending(), false);
  assert.equal(rail.writes, 0);
});

test("user input on the rail stops following at once", () => {
  for (const type of USER_INPUT_EVENTS) {
    const rail = fakeRail(Array(30).fill(100));
    const f = frames();
    followCenter(rail, () => rail.card(25), f.env);
    f.run(2);
    rail.fire(type);
    const at = rail.scrollTop;
    assert.equal(f.pending(), false, `${type} stopped it`);
    rail.heights[0] = 500;
    f.run();
    assert.equal(rail.scrollTop, at, `${type}: no scroll after the user took over`);
  }
});

test("the returned stop ends following (a newer pick replaces an older one)", () => {
  const rail = fakeRail(Array(30).fill(100));
  const f = frames();
  const stop = followCenter(rail, () => rail.card(25), f.env);
  f.run(2);
  stop();
  assert.equal(f.pending(), false);
  assert.equal(rail.listeners.size, 0);
});

test("reduced motion jumps straight to the centered card", () => {
  const rail = fakeRail(Array(30).fill(100));
  const f = frames(true);
  followCenter(rail, () => rail.card(20), f.env);
  f.run(1);
  assert.ok(Math.abs(rail.offCenter(20)) <= 1);
});

test("following never outlasts maxMs, even if the layout never settles", () => {
  const rail = fakeRail(Array(30).fill(100));
  const f = frames();
  followCenter(rail, () => rail.card(15), f.env, { findMs: 3000, settleMs: 400, maxMs: 1000, tauMs: 70 });
  f.run(10_000, (n) => { rail.heights[0] = n % 2 === 0 ? 100 : 300; });
  assert.equal(f.pending(), false);
  assert.ok(f.now <= 1016 + 16);
});
