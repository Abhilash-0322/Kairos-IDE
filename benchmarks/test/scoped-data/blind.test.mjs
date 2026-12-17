// KAI-009 SC4 tooling: the sheet hides labels, the sample is stratified, kappa is right.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadWorld } from "../../scoped-data/lib/corpus.mjs";
import { drawSample, FRACTION, judgmentPool, renderSheet } from "../../scoped-data/tools/blind-sample.mjs";
import { cohensKappa, compare, compareByProvenance } from "../../scoped-data/tools/kappa.mjs";
import { loadManifest, loadSplit } from "../../scoped-data/run.mjs";

const manifest = loadManifest();
const items = loadSplit("test", manifest);
const sample = drawSample(items);

test("the v1 blind sample was drawn from corpus v1 and every sampled item traces into the current test split", () => {
  // Commit c21ec07 verified this sample equals drawSample() over the v1 test split
  // (digest below, commit 2ab77c5). v2 relabels change item classes and IDs, so a
  // fresh draw differs; relabeled items keep their v1 ID as their family instead.
  const v1 = JSON.parse(readFileSync(new URL("../../scoped-data/corpus/blind-sample-v1.json", import.meta.url), "utf8"));
  assert.equal(v1.corpusVersion, 1);
  assert.equal(v1.testDigest, "sha256:aefb3be3b815cf6625492304b2f01639665f181dfa3b06e9029a81db41347c3e");
  assert.equal(v1.ids.length, 187);
  const known = new Set(items.flatMap((i) => [i.id, i.family].filter(Boolean)));
  // v4 withdrew the items mined from private data; each must be listed, so any other loss still fails.
  const withdrawn = JSON.parse(readFileSync(new URL("../../scoped-data/corpus/withdrawn-v4.json", import.meta.url), "utf8")).ids;
  assert.equal(withdrawn.length, 48);
  assert.deepEqual(v1.ids.filter((id) => !known.has(id)), withdrawn);
});

test("the sample is about 15% of the judgment pool and covers every judgment class", () => {
  const pool = judgmentPool(items);
  assert.ok(Math.abs(sample.length - FRACTION * pool.length) <= new Set(pool.map((i) => i.class)).size, `${sample.length} vs ${pool.length}`);
  assert.deepEqual(new Set(sample.map((i) => i.class)), new Set(pool.map((i) => i.class)));
});

test("the sheet contains no labels, classes, reasons, or facts", () => {
  const html = renderSheet(sample, loadWorld(), manifest);
  for (const item of sample) {
    assert.equal(html.includes(item.reason), false, `reason of ${item.id} leaked`);
    if (item.expected.fact && !item.text.includes(item.expected.fact)) assert.equal(html.includes(JSON.stringify(item.expected.fact).slice(1, -1)), false, `fact of ${item.id} leaked`);
  }
  for (const word of ['"expected"', '"class"', '"ambiguity"', "place_user", "reject_secret"]) assert.equal(html.includes(word), false, word);
});

test("Cohen's kappa matches hand-computed values", () => {
  assert.equal(cohensKappa([["a", "a"], ["b", "b"]]), 1);
  // po = 0.5, pe = 0.5 -> 0.
  assert.equal(cohensKappa([["a", "a"], ["a", "b"], ["b", "a"], ["b", "b"]]), 0);
  // 20 items: 15 agree (a,a)x8 (b,b)x7, 5 disagree (a,b)x3 (b,a)x2. po=.75, pe=.55*.5+.45*.5=.5 -> .5
  const pairs = [...Array(8).fill(["a", "a"]), ...Array(7).fill(["b", "b"]), ...Array(3).fill(["a", "b"]), ...Array(2).fill(["b", "a"])];
  assert.equal(cohensKappa(pairs).toFixed(6), "0.500000");
});

function oracleAnswer(item) {
  const e = item.expected;
  if (e.outcome === "reject") return { id: item.id, a: `reject:${e.codes[0]}` };
  const a = e.accept.at(-1);
  return { id: item.id, a: `place:${a.scope}:${a.target_id}` };
}

test("answers that match the labels (including the second accepted answer) give kappa 1 and no disagreements", () => {
  const r = compare(sample, sample.map(oracleAnswer));
  assert.equal(r.kappa, 1);
  assert.equal(r.disagreements.length, 0);
});

test("flipped answers lower kappa and are listed for adjudication", () => {
  const answers = sample.map((item, i) => (i % 5 === 0 ? { id: item.id, a: item.expected.outcome === "reject" ? "place:user:user" : "reject:R_NOT_DURABLE" } : oracleAnswer(item)));
  const r = compare(sample, answers);
  assert.ok(r.kappa < 1);
  assert.equal(r.disagreements.length, Math.ceil(sample.length / 5));
});

test("kappa is reported per answer provenance so model-anchored labels never hide in a pooled number", () => {
  const answers = sample.map((item, i) => {
    const by = ["human", "kimi-confirmed", "kimi-changed"][i % 3];
    const flip = by === "kimi-changed";
    return { ...(flip ? { id: item.id, a: item.expected.outcome === "reject" ? "place:user:user" : "reject:R_NOT_DURABLE" } : oracleAnswer(item)), by };
  });
  const r = compareByProvenance(sample, answers);
  assert.deepEqual(Object.keys(r).sort(), ["human", "kimi-changed", "kimi-confirmed"]);
  assert.equal(r.human.kappa, 1);
  assert.equal(r["kimi-confirmed"].kappa, 1);
  assert.equal(r["kimi-changed"].observed, 0);
  assert.equal(r.human.n + r["kimi-confirmed"].n + r["kimi-changed"].n, sample.length);
  // Answers with no provenance count as human (the original blind sheet's export).
  assert.deepEqual(Object.keys(compareByProvenance(sample, sample.map(oracleAnswer))), ["human"]);
});
