// UUIDv7 layout (RFC 9562 section 5.7) for command_id and view_id ordering
// (M15 sections 2 and 6.5). KAI-073 inventory section 14 found the earlier
// helper wrote the low timestamp bits first, so order broke across a wrap.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uuidv7 } from "../dist/renderer/uuid.js";

const SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("uuidv7 has the RFC 9562 version and variant", () => {
  for (let i = 0; i < 200; i += 1) assert.match(uuidv7(), SHAPE);
  assert.match(uuidv7(0, (b) => b.fill(0xff)), SHAPE);
  assert.match(uuidv7(0, (b) => b.fill(0)), SHAPE);
});

test("the first 48 bits are the big-endian millisecond timestamp", () => {
  const ms = 0x0193a6f07c1e;
  const id = uuidv7(ms, (b) => b.fill(0));
  assert.equal(id, "0193a6f0-7c1e-7000-8000-000000000000");
});

test("string order follows time order across a 32-bit boundary", () => {
  const times = [0xffffffff - 1, 0xffffffff, 0x100000000, 0x100000001, Date.UTC(2026, 10, 23), Date.UTC(2100, 0, 1)];
  const ids = times.map((t) => uuidv7(t, (b) => b.fill(0xff)));
  assert.deepEqual([...ids].sort(), ids);
});

test("random bits come from the fill function", () => {
  const id = uuidv7(0, (b) => { for (let i = 0; i < b.length; i += 1) b[i] = i; });
  assert.equal(id, "00000000-0000-7607-8809-0a0b0c0d0e0f");
});
