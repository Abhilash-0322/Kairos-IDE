import assert from "node:assert/strict";
import { test } from "node:test";
import { charLimit, disclosure, estimateTokens, heading, selectLaunchContext } from "@kairos/context";

function file(scope, target_id, n, len, seed = 0) {
  const path = scope === "user" ? "user/data.md" : scope === "project" ? `projects/${target_id}/data.md` : `tasks/${target_id}/data.md`;
  const lines = ["# Authored heading", "An authored note that is never injected."];
  for (let i = 0; i < n; i++) lines.push(`- ${`fact ${scope} ${i} ${seed} `.padEnd(len, "x")}`);
  return { scope, target_id, path, lines };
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

test("every launch estimates at or under H, and two runs are byte-identical", () => {
  for (let i = 0; i < 300; i++) {
    const n = (i * 37) % 25;
    const len = 10 + ((i * 53) % 190);
    const input = {
      x_tokens: 800,
      h_tokens: 799,
      user: file("user", "user", n, len, i),
      project: file("project", "orchid", (n + 5) % 30, len, i),
      task: file("task", "ORC-001", (n + 11) % 20, len, i),
    };
    const a = selectLaunchContext(input);
    assert.ok(a.estimated_tokens <= input.h_tokens, `launch ${i}: ${a.estimated_tokens} > ${input.h_tokens}`);
    assert.equal(a.text, selectLaunchContext(input).text, `launch ${i} not byte-identical`);
  }
});

test("saturated scopes exclude facts, keep floors, disclose the fullest scope, and prefer the newest", () => {
  const out = selectLaunchContext({ x_tokens: 800, h_tokens: 799, user: file("user", "user", 16, 120), project: file("project", "orchid", 24, 120), task: file("task", "ORC-001", 16, 120) });
  assert.ok(out.estimated_tokens <= 799);
  assert.ok(out.selected.every((s) => s.count > 0), "every scope keeps its floor");
  assert.match(out.text, /\(\d+ more facts not shown\. Read projects\/orchid\/data\.md for the rest\.\)\n$/);
  assert.ok(out.text.includes("fact task 15 "));
});

test("a cap too small for the frame and disclosure returns an empty block with every fact excluded", () => {
  const input = { x_tokens: 2, h_tokens: 1, user: file("user", "user", 1, 20), project: file("project", "orchid", 1, 20), task: file("task", "ORC-001", 1, 20) };
  const out = selectLaunchContext(input);
  assert.equal(out.text, "");
  assert.equal(out.estimated_tokens, 0);
  assert.equal(out.excluded.reduce((n, e) => n + e.count, 0), 3);
});

test("the disclosure reserves a 3-digit count and the longest path", () => {
  assert.equal(disclosure(999, "x".repeat(20)), "\n(999 more facts not shown. Read xxxxxxxxxxxxxxxxxxxx for the rest.)\n");
  assert.equal(heading({ scope: "user", target_id: "user", path: "user/data.md", lines: [] }), "\n### User\n");
  assert.equal(heading({ scope: "task", target_id: "ORC-001", path: "tasks/ORC-001/data.md", lines: [] }), "\n### Task ORC-001\n");
});
