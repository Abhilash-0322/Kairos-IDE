// KAI-088 D1: user prompts are capped by UTF-8 bytes on a code-point boundary, never by characters.
import assert from "node:assert/strict";
import { test } from "node:test";
import { capPrompt, PROMPT_MAX_BYTES } from "@kairos/context";

const BODY_CAP = 65_536; // M8 section 11: the whole agent.report body.
const utf8 = (s) => Buffer.byteLength(s, "utf8");
const decodesCleanly = (s) => Buffer.from(s, "utf8").toString("utf8") === s && s.isWellFormed();
/** The observation body a hook client sends, at its largest realistic envelope. */
const body = (prompt) => JSON.stringify({
  kind: "observation", session_id: "019ab3c2-7c1e-7d2a-9b3c-4d5e6f708191", runtime_epoch: 4294967295,
  observation: { hook_event_name: "UserPromptSubmit", session_id: "x".repeat(256), turn_id: "t".repeat(256), source: "s".repeat(256),
    agent_type: "a".repeat(256), agent_id: "b".repeat(256), tool_name: "n".repeat(256), kairos_observed_at: Number.MAX_SAFE_INTEGER, user_prompt: prompt, user_prompt_truncated: true },
});

const cases = [
  ["ASCII", "a"],
  ["CJK (3 bytes)", "漢"],
  ["emoji (4 bytes, a surrogate pair)", "🙂"],
  ["ZWJ family emoji", "👨‍👩‍👧‍👦"],
  ["JSON escapes (quote, backslash, control)", "\"\\\u0001"],
];

for (const [name, unit] of cases) {
  test(`capPrompt, ${name}: at the cap is kept whole, over it is cut on a code point, and the body stays under 64 KiB`, () => {
    for (const measure of ["utf8", "json"]) {
      const cost = (s) => (measure === "json" ? utf8(JSON.stringify(s)) - 2 : utf8(s));
      // Exactly at the cap, or the largest whole repetition under it.
      const reps = Math.floor(PROMPT_MAX_BYTES / cost(unit));
      const at = capPrompt(unit.repeat(reps), PROMPT_MAX_BYTES, measure);
      assert.equal(at.truncated, false, `${measure} at cap`);
      assert.equal(at.text, unit.repeat(reps));
      // Well over the cap: 3x the characters a character limit would allow.
      const over = capPrompt(unit.repeat(PROMPT_MAX_BYTES * 3), PROMPT_MAX_BYTES, measure);
      assert.equal(over.truncated, true, `${measure} over cap`);
      assert.ok(cost(over.text) <= PROMPT_MAX_BYTES, `${measure}: ${cost(over.text)} bytes`);
      assert.ok(cost(over.text) > PROMPT_MAX_BYTES - 16, "cut at the last code point that fits, not earlier");
      assert.equal(over.bytes, utf8(over.text), "bytes is the UTF-8 length");
      assert.ok(decodesCleanly(over.text), "no split surrogate pair or multi-byte sequence");
      if (measure === "json") assert.ok(utf8(body(over.text)) < BODY_CAP, `body ${utf8(body(over.text))} bytes`);
    }
  });
}

test("a character limit is not a byte limit: 61,440 CJK characters are 184,320 bytes and get cut", () => {
  const raw = "漢".repeat(61_440);
  assert.equal(utf8(raw), 184_320);
  const capped = capPrompt(raw);
  assert.equal(capped.truncated, true);
  assert.equal(capped.bytes, 61_440);
  assert.equal([...capped.text].length, 20_480);
});

test("a lone surrogate becomes U+FFFD, so stored text always decodes", () => {
  const capped = capPrompt("a\uD800b");
  assert.equal(capped.text, "a�b");
  assert.ok(decodesCleanly(capped.text));
  assert.equal(capped.truncated, false);
});
