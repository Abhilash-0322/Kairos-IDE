// KAI-007 SC8 / M3-C8, model half: the model answers each device query in the
// tail exactly once, and replay-flagged events answer nothing. The client half
// (zero replies from a bound @xterm/xterm) runs in tauri/run.mjs replies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadFixture } from "../../terminal/corpus.mjs";
import { createHeadlessAdapter, DEFAULT_PALETTE, openModel } from "../../terminal/harness.mjs";

const decoder = new TextDecoder();
const { events } = loadFixture({ file: "device-queries.json" });

// Patterns spell ESC as "ESC" and ST as "ST" to keep control characters out of literals.
const rx = (source) => new RegExp(source.replaceAll("ST", "ESC\\\\").replaceAll("ESC", String.fromCharCode(27)), "g");

// One entry per query in device-queries.json, with the reply it must get.
const EXPECTED = [
  ["DA1", rx(String.raw`ESC\[\?[0-9;]+c`), 1],
  ["DA2", rx(String.raw`ESC\[>[0-9;]+c`), 1],
  ["DSR 5", rx(String.raw`ESC\[0n`), 1],
  ["CPR", rx(String.raw`ESC\[\d+;\d+R`), 1],
  ["DECXCPR", rx(String.raw`ESC\[\?\d+;\d+R`), 1],
  ["DECRQM", rx(String.raw`ESC\[\??\d+;\d+\$y`), 2],
  ["DECRQSS", rx(String.raw`ESCP[01]\$r[^ESC]*ST`), 2],
  ["XTWINOPS 18", rx(String.raw`ESC\[8;24;80t`), 1],
  ["OSC 10", rx(String.raw`ESC\]10;rgb:d0d0\/d0d0\/d0d0ST`), 1],
  ["OSC 11 before set", rx(String.raw`ESC\]11;rgb:1010\/1010\/1010ST`), 1],
  ["OSC 11 after set", rx(String.raw`ESC\]11;rgb:1010\/2020\/3030ST`), 1],
  ["OSC 12", rx(String.raw`ESC\]12;rgb:ffff\/ffff\/ffffST`), 1],
  ["OSC 4;1", rx(String.raw`ESC\]4;1;rgb:cdcd\/0000\/0000ST`), 1],
  ["OSC 4;200", rx(String.raw`ESC\]4;200;rgb:ffff\/0000\/d7d7ST`), 1],
];

async function run(replay) {
  const model = openModel(createHeadlessAdapter(), 80, 24);
  const replies = [];
  model.onReply((bytes, afterSeq) => replies.push({ text: decoder.decode(bytes), afterSeq }));
  for (const e of events) await model.apply(e.kind === "output" ? { ...e, replay } : e);
  model.close();
  return replies;
}

test("live: every query in the tail is answered exactly once, in stream order", async () => {
  const replies = await run(false);
  const all = replies.map((r) => r.text).join("");
  for (const [name, pattern, count] of EXPECTED) {
    assert.equal((all.match(pattern) ?? []).length, count, `${name} reply count`);
  }
  const seqs = replies.map((r) => r.afterSeq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "replies follow stream order");
  assert.ok(DEFAULT_PALETTE.ansi.length === 16);
});

test("replay: a replay-flagged feed of the same stream answers nothing", async () => {
  assert.deepEqual(await run(true), []);
});
