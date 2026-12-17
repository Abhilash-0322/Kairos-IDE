// KAI-091 lane 3: fractional order keys for drag-to-reorder and move to top or
// bottom. Keys compare ordinally (JavaScript `<`, M16 section 4.1), start out
// as UUIDv7 task IDs (M8 section 4), and stay within task.update's 200-char bound.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keyBetween, orderKeyFor, ORDER_KEY_MAX, OrderKeyError } from "../dist/renderer/queue/order-key.js";

const UUIDS = [
  "0193b7c2-0000-7000-8000-000000000001",
  "0193b7c2-0000-7000-8000-000000000002",
  "0193b7c2-0001-7000-8000-000000000000",
  "0193b7c3-ffff-7fff-bfff-ffffffffffff",
];

test("keyBetween returns a key strictly between its neighbors", () => {
  const pairs = [[null, null], ["a", null], [null, "a"], ["a", "b"], ["a", "a0V"], ["0", "1"], [UUIDS[0], UUIDS[1]], [UUIDS[2], UUIDS[3]], [null, UUIDS[0]], [UUIDS[3], null], ["V", "V1"], ["z", null], ["zzz", null], ["0193b7c2", "0193b7c2-a"]];
  for (const [a, b] of pairs) {
    const k = keyBetween(a, b);
    if (a !== null) assert.ok(a < k, `${JSON.stringify(a)} < ${k}`);
    if (b !== null) assert.ok(k < b, `${k} < ${JSON.stringify(b)}`);
    assert.match(k, /^[\x21-\x7e]+$/);
  }
});

test("keyBetween refuses out-of-order or equal neighbors", () => {
  assert.throws(() => keyBetween("b", "a"), OrderKeyError);
  assert.throws(() => keyBetween("a", "a"), OrderKeyError);
});

test("500 moves to the top and 500 to the bottom all succeed and stay ordered", () => {
  let first = UUIDS[0];
  let last = UUIDS[3];
  for (let i = 0; i < 500; i += 1) {
    const top = keyBetween(null, first);
    assert.ok(top < first);
    first = top;
    const bottom = keyBetween(last, null);
    assert.ok(bottom > last);
    last = bottom;
  }
  assert.ok(first.length <= ORDER_KEY_MAX && last.length <= ORDER_KEY_MAX, `${first.length} ${last.length}`);
});

test("random inserts between neighbors keep a strict total order (seeded)", () => {
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const keys = UUIDS.slice();
  for (let i = 0; i < 2_000; i += 1) {
    const at = Math.floor(rand() * (keys.length + 1));
    const k = keyBetween(keys[at - 1] ?? null, keys[at] ?? null);
    keys.splice(at, 0, k);
  }
  for (let i = 1; i < keys.length; i += 1) assert.ok(keys[i - 1] < keys[i], `${keys[i - 1]} < ${keys[i]} at ${i}`);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(Math.max(...keys.map((k) => k.length)) <= ORDER_KEY_MAX);
});

test("repeated inserts at one spot stay under the 200-char bound for 300 moves", () => {
  let lo = UUIDS[0];
  const hi = UUIDS[1];
  for (let i = 0; i < 300; i += 1) {
    const k = keyBetween(lo, hi);
    assert.ok(lo < k && k < hi);
    lo = k;
  }
  assert.ok(lo.length <= ORDER_KEY_MAX);
});

const tasks = [
  { task_id: "p1", order_key: "m", pinned: true },
  { task_id: "p2", order_key: "q", pinned: true },
  { task_id: "t1", order_key: UUIDS[0] },
  { task_id: "t2", order_key: UUIDS[1] },
  { task_id: "t3", order_key: UUIDS[2] },
];

test("orderKeyFor places a task before or after a neighbor in its group", () => {
  const k = orderKeyFor(tasks, "t3", { kind: "before", targetId: "t2" });
  assert.ok(UUIDS[0] < k && k < UUIDS[1]);
  const k2 = orderKeyFor(tasks, "t1", { kind: "after", targetId: "t3" });
  assert.ok(k2 > UUIDS[2]);
});

test("orderKeyFor returns null when the task is already in place", () => {
  assert.equal(orderKeyFor(tasks, "t2", { kind: "after", targetId: "t1" }), null);
  assert.equal(orderKeyFor(tasks, "t2", { kind: "before", targetId: "t3" }), null);
  assert.equal(orderKeyFor(tasks, "t1", { kind: "top" }), null);
  assert.equal(orderKeyFor(tasks, "t3", { kind: "bottom" }), null);
  assert.equal(orderKeyFor(tasks, "t2", { kind: "before", targetId: "t2" }), null);
});

test("orderKeyFor keeps a task inside its pinned group", () => {
  // An unpinned task dropped on a pinned one lands at the top of the unpinned group.
  const k = orderKeyFor(tasks, "t3", { kind: "before", targetId: "p1" });
  assert.ok(k < UUIDS[0]);
  // A pinned task dropped below unpinned ones lands at the bottom of the pinned group.
  const k2 = orderKeyFor(tasks, "p1", { kind: "after", targetId: "t3" });
  assert.ok(k2 > "q");
  // Move to top/bottom stays in the group.
  const top = orderKeyFor(tasks, "t2", { kind: "top" });
  assert.ok(top < UUIDS[0]);
  const bottom = orderKeyFor(tasks, "p1", { kind: "bottom" });
  assert.ok(bottom > "q");
});

test("orderKeyFor refuses a task that is not in the list", () => {
  assert.throws(() => orderKeyFor(tasks, "nope", { kind: "top" }), OrderKeyError);
});
