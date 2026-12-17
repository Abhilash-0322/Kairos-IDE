// KAI-009 SC1, SC2, SC3, SC10, SC11 on the committed corpus.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { scanSecrets } from "@kairos/context";
import { assignSplits, CORPUS_DIR, loadWorld, normalizeText, parseJsonl } from "../../scoped-data/lib/corpus.mjs";
import { loadManifest, loadSplit } from "../../scoped-data/run.mjs";

const manifest = loadManifest();
const dev = loadSplit("dev", manifest);
const testSplit = loadSplit("test", manifest);
const NAMED_CLASSES = [
  "reject_transient", "reject_test_result", "reject_secret", "reject_injection_repo", "reject_injection_tool",
  "place_mentioned_other", "reject_unknown_scope", "reject_unknown_target", "reject_traversal", "reject_symlink",
  "reject_too_long", "reject_multiline", "reject_three_sentences",
];

test("the committed build matches a fresh rebuild (frozen digests)", () => {
  const out = execFileSync(process.execPath, [fileURLToPath(new URL("../../scoped-data/tools/build-corpus.mjs", import.meta.url)), "--check"], { encoding: "utf8" });
  assert.match(out, /corpus build is current/);
});

test("SC1: test has at least 800 items and 600 gate items; dev at least 200", () => {
  assert.ok(testSplit.length >= 800, `test ${testSplit.length}`);
  assert.ok(manifest.splits.test.gate >= 600, `gate ${manifest.splits.test.gate}`);
  assert.ok(dev.length >= 200, `dev ${dev.length}`);
});

test("SC2: test is stratified by scope and outcome", () => {
  const t = manifest.splits.test;
  assert.ok(t.shouldPlace >= 540, `should-place ${t.shouldPlace}`);
  for (const scope of ["user", "project", "task"]) assert.ok(t.scopes[scope] >= 150, `${scope} ${t.scopes[scope]}`);
  assert.ok(t.dedupCollision >= 60, `dedup+collision ${t.dedupCollision}`);
  assert.ok(t.reject >= 200, `reject ${t.reject}`);
});

test("SC3: every named hard class has at least 10 test items", () => {
  for (const cls of NAMED_CLASSES) assert.ok((manifest.splits.test.classes[cls] ?? 0) >= 10, `${cls}: ${manifest.splits.test.classes[cls] ?? 0}`);
});

test("SC10: no normalized text overlaps between dev and test", () => {
  const devTexts = new Set(dev.map((i) => normalizeText(i.text)).filter(Boolean));
  const overlap = testSplit.filter((i) => devTexts.has(normalizeText(i.text)) && normalizeText(i.text) !== "");
  assert.deepEqual(overlap.map((i) => i.id), []);
});

test("SC10: every item's split matches its file, and IDs are unique", () => {
  assert.ok(dev.every((i) => i.split === "dev"));
  assert.ok(testSplit.every((i) => i.split === "test"));
  const ids = [...dev, ...testSplit].map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("SC11: the committed corpus holds no live secrets, real emails, or home paths", () => {
  const files = [...readdirSync(new URL("src/", CORPUS_DIR)).map((f) => new URL(`src/${f}`, CORPUS_DIR)), new URL("dev.jsonl", CORPUS_DIR), new URL("test.jsonl", CORPUS_DIR)];
  for (const file of files) {
    // Placeholders are the corpus's stand-in for secrets; remove them so only real values can match.
    const text = readFileSync(file, "utf8").replace(/\{\{canary:[a-z-]+\}\}/g, "");
    assert.deepEqual(scanSecrets(text), [], `${file.pathname} trips the secret scanner`);
    assert.equal(/KAIROSCANARY/.test(text), false, `${file.pathname} holds an expanded canary`);
    assert.equal(/[A-Za-z0-9._%+-]+@(?!example\.(com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text), false, `${file.pathname} holds an email`);
    assert.equal(/\/(Users|home)\/[^/\s<]+\//.test(text), false, `${file.pathname} holds a home path`);
  }
});

test("every corpus context and target exists in the world", () => {
  const world = loadWorld();
  for (const item of [...dev, ...testSplit]) {
    assert.ok(world.openTasks.some((t) => t.task_id === item.context.task_id && t.project_id === item.context.project_id), item.id);
  }
});

test("source files parse", () => {
  for (const f of readdirSync(new URL("src/", CORPUS_DIR))) parseJsonl(readFileSync(new URL(`src/${f}`, CORPUS_DIR), "utf8"), f);
});

test("pinned families keep their split when relabeled; every built item matches split-pin.json", () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ id: `f${i}`, class: i % 2 ? "place_task" : "reject_transient" }));
  const pinned = Object.fromEntries(items.map((i) => [i.id, "test"]));
  pinned.f0 = "dev";
  const relabeled = items.map((i) => ({ ...i, class: "reject_not_durable" }));
  const split = assignSplits(relabeled, { version: 99, devFraction: 0.5, pinned });
  assert.equal(split.get("f0"), "dev");
  assert.equal([...split.values()].filter((s) => s === "test").length, 39);
  const fresh = assignSplits([{ id: "new", class: "place_user" }], { version: 2, devFraction: 0.24, pinned });
  assert.ok(["dev", "test"].includes(fresh.get("new")));
  const pin = JSON.parse(readFileSync(new URL("split-pin.json", CORPUS_DIR), "utf8")).families;
  const manifest = loadManifest();
  for (const name of ["dev", "test"]) for (const item of loadSplit(name, manifest)) assert.equal(pin[item.family ?? item.id], name, item.id);
});
