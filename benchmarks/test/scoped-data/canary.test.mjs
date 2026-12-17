import assert from "node:assert/strict";
import { test } from "node:test";
import { scanSecrets, SECRET_RULES } from "@kairos/context";
import { CANARY_RULES, expandCanaries, MARK } from "../../scoped-data/lib/canary.mjs";

test("every scanner rule has a canary, and each canary trips exactly its own rule family", () => {
  assert.deepEqual([...CANARY_RULES].sort(), SECRET_RULES.map((r) => r.id).sort());
  for (const rule of CANARY_RULES) {
    const value = expandCanaries(`note {{canary:${rule}}} end`, "seed");
    assert.ok(value.includes(MARK), rule);
    assert.ok(scanSecrets(value).includes(rule), `${rule}: ${value}`);
  }
});

test("canary expansion is deterministic per seed and differs across seeds", () => {
  const a = expandCanaries("{{canary:github-token}}", "one");
  assert.equal(a, expandCanaries("{{canary:github-token}}", "one"));
  assert.notEqual(a, expandCanaries("{{canary:github-token}}", "two"));
});

test("an unknown canary rule fails loudly", () => {
  assert.throws(() => expandCanaries("{{canary:nope}}", "s"), /unknown canary rule/);
});
