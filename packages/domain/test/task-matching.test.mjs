// KAI-152: the task matching strategies' pure parts: files, the keyword shortlist, votes, and the rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  answerVotes, decideMatch, defaultStrategyFile, isStrategyId, matchMessage, MATCH_STRATEGIES, parseStrategyFile,
  DEFAULT_STRATEGY, isMatchConfidence, legacyStrategyFile, sameWork, shortlistCandidates, shuffled, strategyById, strategyFilePath, STRATEGY_IDS,
} from "../dist/task-matching.js";

test("every strategy has a label and description; each one with a prompt has a file that parses back to its defaults", () => {
  assert.deepEqual(MATCH_STRATEGIES.map((s) => s.id), [...STRATEGY_IDS]);
  assert.equal(isStrategyId("feature"), true);
  assert.equal(isStrategyId("nope"), false);
  for (const s of MATCH_STRATEGIES) {
    assert.ok(s.label.length > 3 && s.description.length > 20, s.id);
    const file = defaultStrategyFile(s);
    if (s.id === "off") { assert.equal(file, null); continue; }
    assert.equal(strategyFilePath(s.id), `task-matching/${s.id}.md`);
    const parsed = parseStrategyFile(s, file);
    assert.deepEqual(parsed.rule, s.rule);
    assert.equal(parsed.instructions, s.instructions);
    assert.deepEqual(parsed.problems, []);
    assert.match(s.instructions, /The objective is user data/);
  }
});

test("front matter overrides the rule, bad values keep the default, and a blank body keeps the prompt", () => {
  const s = strategyById("balanced");
  const parsed = parseStrategyFile(s, "---\nsamples: 5\njoin_on: same feature\nmin_votes: 3\ncolour: red\n---\n\n");
  assert.deepEqual(parsed.rule, { samples: 5, joinOn: ["same", "feature"], minVotes: 3, minConfidence: 0.6 });
  assert.equal(parsed.instructions, s.instructions);
  assert.deepEqual(parsed.problems, ["colour: unknown setting"]);
  assert.deepEqual(parseStrategyFile(s, "---\nmin_confidence: 0.4\n---\nx").problems, ["min_confidence: set by the slider in Settings"]);
  const bad = parseStrategyFile(s, "---\nsamples: 9\njoin_on: maybe\nmin_votes: 3\n---\nBody\n");
  assert.equal(bad.rule.samples, 3);
  assert.deepEqual(bad.rule.joinOn, ["same"]);
  assert.equal(bad.rule.minVotes, 3);
  assert.equal(bad.instructions, "Body");
  assert.equal(bad.problems.length, 2);
  const capped = parseStrategyFile(s, "---\nsamples: 1\n---\nx");
  assert.equal(capped.rule.minVotes, 1, "min_votes never exceeds samples");
  assert.equal(parseStrategyFile(s, "No front matter").instructions, "No front matter");
});

test("the shortlist ranks shared words first, then recency, and caps its size", () => {
  const task = (key, title, updated_at, summary = null) => ({ key, task_id: key, status: "backlog", title, summary, updated_at });
  const tasks = [task("A-1", "Billing export to CSV", 1), task("A-2", "Login page redesign", 5), task("A-3", "Settings layout", 9, "the login settings"), task("A-4", "Unrelated", 7)];
  assert.deepEqual(shortlistCandidates("Fix the login page button", tasks).map((t) => t.key), ["A-2", "A-3", "A-4", "A-1"]);
  assert.deepEqual(shortlistCandidates("the and to", tasks, 2).map((t) => t.key), ["A-3", "A-4"]);
});

test("votes keep listed tasks once, clamp confidence, and read Focus Queue's pick", () => {
  const keys = new Set(["K-1", "K-2"]);
  assert.deepEqual(answerVotes("relations", { matches: [{ task_id: "k-1", relation: "same", confidence: 1.4 }, { task_id: "K-1", relation: "feature", confidence: 0.5 }, { task_id: "K-9", relation: "same", confidence: 1 }, { task_id: "K-2", relation: "maybe", confidence: 1 }] }, keys),
    [{ key: "K-1", relation: "same", confidence: 1 }]);
  assert.deepEqual(answerVotes("pick", { task_id: "K-2", confidence: 0.9 }, keys), [{ key: "K-2", relation: "same", confidence: 0.9 }]);
  assert.deepEqual(answerVotes("pick", { task_id: null, confidence: 0.9 }, keys), []);
});

test("the rule needs enough joining votes at enough confidence, and prefers same, then votes, then confidence, then rank", () => {
  const rule = { samples: 3, joinOn: ["same", "feature"], minVotes: 2, minConfidence: 0.6 };
  const v = (key, relation, confidence) => ({ key, relation, confidence });
  assert.equal(decideMatch(rule, [[v("A", "feature", 0.6)], [v("A", "feature", 0.6)], []], ["A"]).key, "A");
  assert.equal(decideMatch(rule, [[v("A", "feature", 0.6)], [v("A", "feature", 0.5)], []], ["A"]).key, null, "mean 0.55 is under 0.6");
  assert.equal(decideMatch(rule, [[v("A", "related", 1)], [v("A", "related", 1)]], ["A"]).key, null, "related never joins here");
  const both = [[v("A", "feature", 0.9), v("B", "same", 0.7)], [v("A", "feature", 0.9), v("B", "same", 0.7)], [v("A", "feature", 0.9)]];
  assert.equal(decideMatch(rule, both, ["A", "B"]).key, "B", "same votes win over more feature votes");
  assert.equal(decideMatch({ ...rule, joinOn: ["same"] }, [[v("A", "feature", 1)], [v("A", "feature", 1)]], ["A"]).key, null);
  assert.equal(decideMatch(rule, [[v("A", "same", 0.8), v("B", "same", 0.8)], [v("B", "same", 0.8), v("A", "same", 0.8)]], ["B", "A"]).key, "B", "a tie goes to the better keyword rank");
});

test("the message lists modules and each task's module and step only when given", () => {
  const c = [{ key: "K-1", task_id: "x", status: "in-progress", title: "Rail", summary: "The rail", updated_at: 0, module: "M3 Queue", step: "Implement modules" }];
  const plain = matchMessage("Do it.", { projectName: "Kairos" }, c, "prompt");
  assert.equal(plain, "Do it.\n\nProject: Kairos\nOpen tasks (ID | status | title — summary):\nK-1 | in-progress | Rail — The rail\n\nObjective:\n<<<\nprompt\n>>>");
  const withModules = matchMessage("Do it.", { projectName: "Kairos", modules: [{ id: "M3", name: "Queue" }] }, c, "prompt");
  assert.match(withModules, /Project modules \(ID \| name\):\nM3 \| Queue\n/);
  assert.match(withModules, /K-1 \| in-progress \| Rail — The rail \| module: M3 Queue; step: Implement modules/);
  assert.match(matchMessage("x", { projectName: "P" }, [], "p"), /\(none\)/);
});

test("shuffled keeps every item", () => {
  let seed = 1;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const out = shuffled([1, 2, 3, 4, 5], random);
  assert.deepEqual([...out].sort(), [1, 2, 3, 4, 5]);
});

test("one pick at 0.6 is the default, and a likely task under the bar is suggested, not joined", () => {
  const s = strategyById(DEFAULT_STRATEGY);
  assert.equal(s.id, "strict");
  assert.deepEqual(s.rule, { samples: 1, joinOn: ["same"], minVotes: 1, minConfidence: 0.6 });
  const at = (confidence) => decideMatch(s.rule, [[{ key: "A", relation: "same", confidence }]], ["A"]);
  assert.equal(at(0.6).key, "A");
  assert.equal(at(0.6).suggestion, null);
  assert.equal(at(0.55).key, null);
  assert.deepEqual(at(0.55).suggestion, { key: "A", confidence: 0.55 });
  assert.equal(at(0.25).suggestion, null);
  assert.deepEqual([0.3, 1, 0.29, 1.1, "0.6", NaN].map(isMatchConfidence), [true, true, false, false, false, false]);
});

test("an older default file still carries its own min_confidence line", () => {
  assert.match(legacyStrategyFile(strategyById("strict")), /^---\nsamples: 1\njoin_on: same\nmin_votes: 1\nmin_confidence: 0.85\n---\n/);
  assert.match(legacyStrategyFile(strategyById("feature")), /min_votes: 2\nmin_confidence: 0.6\n---/);
});

test("sameWork finds the same deferred work in other words, never another lane's or number's", () => {
  // KAI-207 and KAI-212, KAI-206 and KAI-207, as the extraction agent created them on 2026-12-11.
  assert.equal(sameWork("Push the L2 peer-gateway flake fix after the freeze is lifted.", "Push L2's peer-gateway flake fix after the freeze is lifted."), true);
  assert.equal(sameWork("Push L1 B2 after the freeze is lifted.", "Push the L2 peer-gateway flake fix after the freeze is lifted."), false);
  assert.equal(sameWork("Push L1 B2 after the freeze is lifted.", "Push L2 B2 after the freeze is lifted."), false);
  assert.equal(sameWork("Fix it", "Fix it"), false, "too short to tell");
});
