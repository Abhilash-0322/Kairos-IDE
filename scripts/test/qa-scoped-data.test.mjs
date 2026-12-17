// The scoped-data QA script's guards (scripts/qa/scoped-data-e2e.mjs): it
// refuses any root that could hold real Kairos or Focus Queue data, its facts
// obey M6 section 3, and its launch-context check matches whole fact lines.
// The script itself is exercised live (docs/usage-cli.md, Context section).
import assert from "node:assert/strict";
import { test } from "node:test";
import { FACTS, missingFacts, rootProblem } from "../qa/scoped-data-e2e.mjs";

const env = { home: "/Users/q", temp: "/var/folders/x/T" };

test("rootProblem allows only temp or scratchpad roots outside real data folders", () => {
  assert.equal(rootProblem("/var/folders/x/T/kairos-qa-1", env), null);
  assert.equal(rootProblem("/tmp/kairos-qa", env), null);
  assert.equal(rootProblem("/private/tmp/claude/scratchpad/qa", env), null);
  assert.match(rootProblem("/Users/q/Library/Application Support/Kairos", env), /overlaps .*Application Support/);
  assert.match(rootProblem("/Users/q/Library/Application Support/ECC Focus Queue/tasks/KAI-088", env), /overlaps/);
  assert.match(rootProblem("/Users/q/Library", env), /overlaps/, "a parent of the real data folder is refused too");
  assert.match(rootProblem("/Users/q/code/qa", env), /not under a temp folder/);
  assert.match(rootProblem("/var/folders/x/Temp-lookalike/qa", env), /not under a temp folder/);
});

test("the QA facts obey M6 section 3: one line, at most 200 code points and 2 sentences", () => {
  for (const fact of Object.values(FACTS)) {
    assert.equal(fact, fact.trim());
    assert.ok([...fact].length <= 200, fact);
    assert.doesNotMatch(fact, /[\n\r\v\f\u0085\u2028\u2029]/);
    assert.ok(fact.split(/(?<=[.!?])\s+/).length <= 2, fact);
  }
  assert.equal(new Set(Object.values(FACTS)).size, 4, "distinct facts, so none is a duplicate");
});

test("missingFacts matches whole `- <fact>` lines only", () => {
  const block = `## Kairos context\n\n### User\n- ${FACTS.user}\n\n### Task QA-1\n- ${FACTS.task}\n- ${FACTS.agent}\n`;
  assert.deepEqual(missingFacts(block), [FACTS.project]);
  assert.deepEqual(missingFacts(`${block}### Project p\n- ${FACTS.project}\n`), []);
  assert.deepEqual(missingFacts(`mentions ${FACTS.user} inline`, [FACTS.user]), [FACTS.user]);
});
