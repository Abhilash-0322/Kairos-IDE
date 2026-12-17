import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILT_IN_PROMPTS } from "@kairos/domain/builtin-prompts";
import { BuiltInPromptsSection, BuiltInPromptReader } from "../dist/renderer/settings/harness-prompts.js";

test("the built-in catalog renders without a project, daemon, or editing controls", () => {
  const html = renderToStaticMarkup(createElement(BuiltInPromptsSection));
  assert.match(html, /Built-in agent prompts/);
  assert.equal([...html.matchAll(/aria-expanded="false"/g)].length, BUILT_IN_PROMPTS.length);
  for (const p of BUILT_IN_PROMPTS) assert.ok(html.includes(`aria-controls="builtin-${p.id}"`));
  assert.match(html, /Not available in Kairos/);
  assert.doesNotMatch(html, /<input|<textarea|contenteditable|disabled=/);
});

test("every reader renders instructions and availability with no editor or sign-off control", () => {
  for (const prompt of BUILT_IN_PROMPTS) {
    const html = renderToStaticMarkup(createElement(BuiltInPromptReader, { prompt }));
    assert.ok(html.includes('role="region"'));
    assert.ok(html.includes(prompt.available ? "read-only" : "Not available in Kairos"));
    assert.doesNotMatch(html, /<input|<textarea|contenteditable|Sign off|Save changes/);
    if (["task-placement", "data-extraction", "live-status"].includes(prompt.id)) assert.match(html, /&gt;&gt;&gt;/, "prompt delimiters stay visible verbatim");
    if (prompt.id.endsWith("generator") && prompt.id !== "contract-generator") assert.match(html, /Full planning guideline/);
  }
});
