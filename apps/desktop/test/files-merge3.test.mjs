// KAI-091 Lane 5 (M17 conflict UX, decision C): the line-based three-way
// merge auto-merges non-overlapping edits, reports overlapping or touching
// edits as conflicts, and the diff it builds on round-trips.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diffLines, merge3, textEdits } from "../dist/renderer/files/merge3.js";

const lines = (...xs) => xs.join("\n");
const base = lines("one", "two", "three", "four", "five", "six", "seven", "");

test("identity cases: one side unchanged takes the other side", () => {
  const mine = base.replace("two", "TWO");
  assert.deepEqual(merge3(base, mine, base), { clean: true, text: mine });
  assert.deepEqual(merge3(base, base, mine), { clean: true, text: mine });
  assert.deepEqual(merge3(base, mine, mine), { clean: true, text: mine });
});

test("non-overlapping edits on both sides merge", () => {
  const mine = base.replace("two", "TWO");
  const theirs = base.replace("six", "SIX");
  const result = merge3(base, mine, theirs);
  assert.equal(result.clean, true);
  assert.equal(result.text, lines("one", "TWO", "three", "four", "five", "SIX", "seven", ""));
});

test("an insertion on one side and a deletion far away on the other merge", () => {
  const mine = base.replace("three\n", "three\ninserted\n");
  const theirs = base.replace("six\n", "");
  const result = merge3(base, mine, theirs);
  assert.equal(result.clean, true);
  assert.equal(result.text, lines("one", "two", "three", "inserted", "four", "five", "seven", ""));
});

test("an agent appending at the end merges with a user edit near the top", () => {
  const mine = base.replace("one", "ONE");
  const theirs = `${base}eight\n`;
  const result = merge3(base, mine, theirs);
  assert.equal(result.clean, true);
  assert.equal(result.text, lines("ONE", "two", "three", "four", "five", "six", "seven", "eight", ""));
});

test("overlapping edits to the same line conflict", () => {
  const result = merge3(base, base.replace("four", "mine"), base.replace("four", "theirs"));
  assert.deepEqual(result, { clean: false, conflicts: 1, reason: "overlap" });
});

test("edits to adjacent lines conflict (never interleave neighbouring writes)", () => {
  const result = merge3(base, base.replace("four", "FOUR"), base.replace("five", "FIVE"));
  assert.equal(result.clean, false);
});

test("insertions at the same point conflict unless identical", () => {
  const mine = base.replace("three\n", "three\nA\n");
  const theirs = base.replace("three\n", "three\nB\n");
  assert.equal(merge3(base, mine, theirs).clean, false);
  assert.deepEqual(merge3(base, mine, mine), { clean: true, text: mine });
});

test("identical overlapping edits on both sides merge as one", () => {
  const both = base.replace("four", "same");
  const mine = both.replace("one", "ONE");
  const theirs = both.replace("seven", "SEVEN");
  const result = merge3(base, mine, theirs);
  assert.equal(result.clean, true);
  assert.equal(result.text, lines("ONE", "two", "three", "same", "five", "six", "SEVEN", ""));
});

test("two conflicts are counted separately", () => {
  const mine = base.replace("two", "m2").replace("six", "m6");
  const theirs = base.replace("two", "t2").replace("six", "t6");
  assert.deepEqual(merge3(base, mine, theirs), { clean: false, conflicts: 2, reason: "overlap" });
});

test("past the edit budget the merge reports a conflict instead of guessing", () => {
  const big = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
  const mine = big.split("\n").map((l, i) => (i % 2 === 0 ? `${l} mine` : l)).join("\n");
  const theirs = big.split("\n").map((l, i) => (i % 2 === 1 ? `${l} theirs` : l)).join("\n");
  assert.deepEqual(merge3(big, mine, theirs, 10), { clean: false, conflicts: 1, reason: "too_large" });
});

// Deterministic pseudo-random edits for property checks.
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function mutate(text, rand, count) {
  const xs = text.split("\n");
  for (let i = 0; i < count; i += 1) {
    const at = Math.floor(rand() * (xs.length + 1));
    const op = rand();
    if (op < 0.33 && xs.length > 1) xs.splice(Math.min(at, xs.length - 1), 1);
    else if (op < 0.66) xs.splice(at, 0, `ins${Math.floor(rand() * 1000)}`);
    else if (xs.length > 0) xs[Math.min(at, xs.length - 1)] = `chg${Math.floor(rand() * 1000)}`;
  }
  return xs.join("\n");
}

function applyHunks(a, b, hunks) {
  const as = a.split("\n");
  const bs = b.split("\n");
  const out = [];
  let at = 0;
  for (const h of hunks) {
    out.push(...as.slice(at, h.aStart), ...bs.slice(h.bStart, h.bEnd));
    at = h.aEnd;
  }
  out.push(...as.slice(at));
  return out.join("\n");
}

function applyEdits(text, edits) {
  let out = text;
  for (const e of [...edits].sort((x, y) => y.from - x.from)) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
  return out;
}

test("diff and textEdits round-trip on 300 random edit pairs", () => {
  const rand = rng(91);
  for (let i = 0; i < 300; i += 1) {
    const a = mutate("a\nb\nc\nd\ne\nf\ng\nh", rand, Math.floor(rand() * 6));
    const b = mutate(a, rand, Math.floor(rand() * 8));
    const hunks = diffLines(a, b);
    assert.equal(applyHunks(a, b, hunks), b, `hunks for ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
    for (let j = 1; j < hunks.length; j += 1) assert.ok(hunks[j].aStart > hunks[j - 1].aEnd, "hunks are separated by a matched line");
    assert.equal(applyEdits(a, textEdits(a, b)), b, `edits for ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
  }
});

test("a clean merge keeps every change from both sides (random disjoint edits)", () => {
  const rand = rng(7);
  const baseLines = Array.from({ length: 40 }, (_, i) => `L${i}`);
  for (let i = 0; i < 200; i += 1) {
    const mine = [...baseLines];
    const theirs = [...baseLines];
    // mine edits the first half, theirs the second, with a gap of two lines.
    const m = Math.floor(rand() * 18);
    const t = 21 + Math.floor(rand() * 18);
    mine[m] = `mine${i}`;
    theirs[t] = `theirs${i}`;
    const result = merge3(baseLines.join("\n"), mine.join("\n"), theirs.join("\n"));
    assert.equal(result.clean, true);
    const expected = [...baseLines];
    expected[m] = `mine${i}`;
    expected[t] = `theirs${i}`;
    assert.equal(result.text, expected.join("\n"));
  }
});
