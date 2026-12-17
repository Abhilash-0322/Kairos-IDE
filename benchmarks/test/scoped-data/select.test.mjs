import assert from "node:assert/strict";
import { test } from "node:test";
import { charLimit, selectLaunchContext } from "../../tokens/select.mjs";
import { estimateTokens } from "@kairos/context";

function file(scope, target_id, n, len, seed = 0) {
  const path = scope === "user" ? "user/data.md" : scope === "project" ? `projects/${target_id}/data.md` : `tasks/${target_id}/data.md`;
  const lines = ["# Authored heading", "An authored note that is never injected."];
  for (let i = 0; i < n; i++) lines.push(`- ${`fact ${scope} ${i} ${seed} `.padEnd(len, "x")}`);
  return { scope, target_id, path, lines };
}

function lcg(seed) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

test("charLimit is the largest character count whose estimate fits the cap", () => {
  assert.equal(charLimit(799), 3197);
  assert.equal(estimateTokens(charLimit(799)), 799);
  assert.equal(estimateTokens(charLimit(799) + 1), 800);
});

test("empty scopes cost nothing", () => {
  const out = selectLaunchContext({ x_tokens: 800, h_tokens: 799, user: file("user", "user", 0, 10), project: file("project", "orchid", 0, 10), task: file("task", "ORC-001", 0, 10) });
  assert.equal(out.text, "");
  assert.equal(out.estimated_tokens, 0);
});

test("small scopes are taken whole, in user, project, task order, with no authored notes", () => {
  const out = selectLaunchContext({ x_tokens: 800, h_tokens: 799, user: file("user", "user", 2, 20), project: file("project", "orchid", 2, 20), task: file("task", "ORC-001", 2, 20) });
  assert.ok(out.text.startsWith("## Kairos context\n\n### User\n- fact user 0"));
  assert.ok(out.text.indexOf("### Project orchid") < out.text.indexOf("### Task ORC-001"));
  assert.ok(!out.text.includes("authored note"));
  assert.ok(!out.text.includes("more facts not shown"));
  assert.deepEqual(out.excluded, []);
});

test("3,000 random inputs never exceed the cap, and repeats are byte-identical", () => {
  const rand = lcg(42);
  for (let i = 0; i < 3000; i++) {
    const x = 50 + Math.floor(rand() * 1200);
    const input = {
      x_tokens: x,
      h_tokens: x - 1,
      user: file("user", "user", Math.floor(rand() * 30), 10 + Math.floor(rand() * 190), i),
      project: file("project", "orchid", Math.floor(rand() * 40), 10 + Math.floor(rand() * 190), i),
      task: file("task", "ORC-001", Math.floor(rand() * 30), 10 + Math.floor(rand() * 190), i),
    };
    const a = selectLaunchContext(input);
    assert.ok(a.estimated_tokens <= input.h_tokens, `launch ${i}: ${a.estimated_tokens} > ${input.h_tokens}`);
    assert.equal(a.text, selectLaunchContext(input).text);
  }
});

test("saturated scopes exclude facts, keep floors, and disclose the fullest scope", () => {
  const out = selectLaunchContext({ x_tokens: 800, h_tokens: 799, user: file("user", "user", 16, 120), project: file("project", "orchid", 24, 120), task: file("task", "ORC-001", 16, 120) });
  assert.ok(out.estimated_tokens <= 799);
  assert.ok(out.selected.every((s) => s.count > 0), "every scope keeps its floor");
  assert.match(out.text, /\(\d+ more facts not shown\. Read projects\/orchid\/data\.md for the rest\.\)\n$/);
  // Newest first: the last task fact is selected.
  assert.ok(out.text.includes("fact task 15 "));
});
