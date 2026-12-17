// KAI-110: concept.md is a verbatim, append-only record of the user's prompts (the maintainer,
// 2026-12-02). These cases pin "extracted, not processed": the text survives byte for byte,
// owner edits are never touched, and reruns never duplicate an entry.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  appendConceptPrompts,
  conceptRecordHeader,
  recordedPromptHashes,
  selectConceptPrompts,
} from "../dist/development/index.js";

function prompt(text, receivedAt, taskKey, source = "claude", extra = {}) {
  return { sha256: createHash("sha256").update(text, "utf8").digest("hex"), text, receivedAt, taskKey, source, ...extra };
}

test("each task's first prompt and every prompt of concept-linked tasks are selected, in time order", () => {
  const prompts = [
    prompt("second for KAI-002", "2026-12-02T10:05:00Z", "KAI-002"),
    prompt("first for KAI-002", "2026-12-02T10:00:00Z", "KAI-002"),
    prompt("brainstorm one", "2026-12-01T09:00:00Z", "KAI-001"),
    prompt("brainstorm two", "2026-12-01T09:30:00Z", "KAI-001"),
    prompt("no task", "2026-12-01T08:00:00Z", undefined),
  ];
  const picked = selectConceptPrompts(prompts, ["kai-001"]).map((p) => p.text);
  assert.deepEqual(picked, ["brainstorm one", "brainstorm two", "first for KAI-002"]);
});

test("prompts are copied verbatim, including fences, whitespace and trailing newlines", () => {
  const tricky = "  keep my indent\n```js\nconst x = 1;\n```\n\ttab and trailing space \n";
  const { markdown, added } = appendConceptPrompts(null, [prompt(tricky, "2026-12-02T17:38:00Z", "KAI-110", "claude")], "Kairos");
  assert.equal(added, 1);
  assert.ok(markdown.startsWith(conceptRecordHeader("Kairos")));
  assert.ok(markdown.includes("### 2026-12-02 17:38 UTC · KAI-110 · claude"));
  assert.ok(markdown.includes(`\`\`\`\`text\n${tricky}\`\`\`\``), "a longer fence wraps text that contains ```");
});

test("reruns append only new prompts and never change existing content", () => {
  const a = prompt("idea A", "2026-12-01T00:00:00Z", "KAI-001");
  const b = prompt("idea B", "2026-12-01T00:01:00Z", "KAI-001");
  const first = appendConceptPrompts(null, [a], "P").markdown;
  const edited = `${first}\nMy own note, typed by hand.\n`;
  const again = appendConceptPrompts(edited, [a, b], "P");
  assert.equal(again.added, 1);
  assert.ok(again.markdown.startsWith(edited), "owner edits stay byte for byte");
  assert.deepEqual([...recordedPromptHashes(again.markdown)].sort(), [a.sha256, b.sha256].sort());
  const third = appendConceptPrompts(again.markdown, [a, b], "P");
  assert.equal(third.added, 0);
  assert.equal(third.markdown, again.markdown);
});

test("no prompts means nothing to write, and a capture cut is flagged without changing the text", () => {
  assert.equal(appendConceptPrompts(null, [], "P").added, 0);
  const cut = appendConceptPrompts(null, [prompt("long…", "2026-12-01T00:00:00Z", "KAI-001", "codex", { truncated: true })], "P");
  assert.ok(cut.markdown.includes("_Cut at Kairos's prompt capture limit._"));
});
