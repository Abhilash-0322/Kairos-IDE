// IN: input frames, checks 1 to 6, acknowledgements, and ordering (M2 section 7.4, rule O5).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { assertClean, payload, spawnChild, startHost, uuid } from "../../pty/lib/harness.mjs";
import { LIMITS } from "../../pty/lib/client.mjs";

describe("input", () => {
  let host;
  let c;
  before(async () => {
    host = await startHost({ model: "none" });
    c = await host.connect();
  });
  after(async () => {
    await c.close();
    await host.stop();
    assertClean(null, c);
  });

  function acks(key, from = 0) {
    return c.events.slice(from).filter((e) => e.type === "pty.input_ack" && e.body.session_id === key.session_id && e.body.runtime_epoch === key.runtime_epoch);
  }

  async function echo() {
    const child = await spawnChild(c, "echo");
    await c.waitOutput(child.key, "READY;");
    return child;
  }

  test("IN-01 [M2 §7.4] input reaches the child and pty.input_ack reports the last accepted input_seq", async () => {
    const { key } = await echo();
    c.input(key, 1, 1, "abc");
    c.input(key, 2, 1, "def");
    await c.waitOutput(key, "abcdef");
    await c.until(() => acks(key).some((a) => a.body.through_input_seq === 2 && !a.body.error), 2_000, "M2 §7.4 ack through 2");
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
  });

  test("IN-02 [M2 §7.4 check 1] an unknown key is E_SESSION_UNKNOWN; a wrong epoch is E_STALE_EPOCH", async () => {
    const unknown = { session_id: uuid(), runtime_epoch: 1 };
    c.input(unknown, 1, 1, "x");
    await c.until(() => acks(unknown).some((a) => a.body.error === "E_SESSION_UNKNOWN"), 2_000, "M2 §7.4 E_SESSION_UNKNOWN");
    const { key } = await echo();
    const stale = { ...key, runtime_epoch: 9 };
    c.input(stale, 1, 1, "x");
    await c.until(() => acks(stale).some((a) => a.body.error === "E_STALE_EPOCH"), 2_000, "M2 §7.4 E_STALE_EPOCH");
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
  });

  test("IN-03 [M2 §7.4 check 2] input to an exited session is E_SESSION_EXITED", async () => {
    const child = await spawnChild(c, "exit", ["0"]);
    await c.waitExit(child.key);
    c.input(child.key, 1, 1, "x");
    await c.until(() => acks(child.key).some((a) => a.body.error === "E_SESSION_EXITED"), 2_000, "M2 §7.4 E_SESSION_EXITED");
  });

  test("IN-04 [M2 §7.4 check 3] a duplicate input_seq is discarded and acknowledged, never written twice", async () => {
    const { key, stream } = await echo();
    c.input(key, 1, 1, "once-");
    c.input(key, 1, 1, "once-");
    c.input(key, 2, 1, "end;");
    await c.waitOutput(key, "end;");
    assert.equal(stream.text.split("once-").length - 1, 1, "M2 §7.4: the duplicate frame was not written");
    assert.ok(!acks(key).some((a) => a.body.error), "M2 §7.4: a duplicate is acknowledged without error");
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
  });

  test("IN-05 [M2 §7.4 check 4] a stale lease_gen is E_LEASE_FENCED and does not advance last_input_seq", async () => {
    const { key, stream } = await echo();
    await c.request("lease.set", { ...key, lease_gen: 3 });
    const from = c.events.length;
    c.input(key, 1, 2, "fenced");
    await c.until(() => acks(key, from).some((a) => a.body.error === "E_LEASE_FENCED"), 2_000, "M2 §7.4 E_LEASE_FENCED");
    c.input(key, 1, 3, "ok;");
    await c.waitOutput(key, "ok;");
    assert.ok(!stream.text.includes("fenced"), "a fenced frame never reaches the PTY");
    const list = (await c.request("session.list", {})).sessions.find((s) => s.session_id === key.session_id);
    assert.equal(list.last_input_seq, 1, "M2 §7.4: the fenced frame did not advance last_input_seq");
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
  });

  test("IN-06 [M2 §7.4 check 5] a skipped input_seq is E_INPUT_GAP", async () => {
    const { key } = await echo();
    c.input(key, 1, 1, "a");
    c.input(key, 3, 1, "c");
    await c.until(() => acks(key).some((a) => a.body.error === "E_INPUT_GAP" && a.body.through_input_seq === 1), 2_000, "M2 §7.4 E_INPUT_GAP");
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
  });

  test("IN-07 [M2 §7.4 check 6, M2-C21] input beyond input_window to a child that reads nothing is E_INPUT_WINDOW", async () => {
    const child = await spawnChild(c, "read-nothing", ["raw"]);
    await c.waitOutput(child.key, "READY;");
    const block = Buffer.alloc(LIMITS.max_output_chunk, 0x61);
    let seq = 0;
    const sent = 40;
    for (let i = 0; i < sent; i += 1) {
      seq += 1;
      c.input(child.key, seq, 1, block);
    }
    await c.until(() => acks(child.key).some((a) => a.body.error === "E_INPUT_WINDOW"), 5_000, "M2 §7.4 E_INPUT_WINDOW once 1 MiB is held");
    const refusal = acks(child.key).find((a) => a.body.error === "E_INPUT_WINDOW");
    assert.ok(refusal.body.through_input_seq * block.length <= LIMITS.input_window + 64 * 1024 + 4_096, `accepted ${refusal.body.through_input_seq} frames, beyond input_window plus kernel buffer`);
    await c.request("pty.terminate", { ...child.key, grace_ms: 0 });
    await c.waitExit(child.key);
  });

  test("IN-08 [M2 §7.4, R3] a 1 MiB paste paced by acknowledgements arrives byte-exact", async () => {
    const size = 1_048_576;
    const data = payload(size, 42);
    const child = await spawnChild(c, "sink", [size]);
    await c.waitOutput(child.key, "READY;");
    let seq = 0;
    for (let at = 0; at < size; at += 16_384) {
      seq += 1;
      c.input(child.key, seq, 1, data.subarray(at, at + 16_384));
      if (seq % 32 === 0) {
        const target = seq;
        await c.until(() => acks(child.key).some((a) => a.body.through_input_seq >= target - 16) || acks(child.key).some((a) => a.body.error), 10_000, "ack pacing");
      }
    }
    const errors = acks(child.key).filter((a) => a.body.error);
    assert.deepEqual(errors.map((a) => a.body.error), [], "pacing within input_window produces no refusals");
    const match = await c.waitOutput(child.key, /SINK:(\d+):([0-9a-f]{64});/, 20_000, "sink reports its digest");
    assert.equal(Number(match[1]), size);
    assert.equal(match[2], createHash("sha256").update(data).digest("hex"), "R3: paste bytes exact");
  });

  test("IN-09 [M2 §4.3, R3] UTF-8 split across input frames arrives intact", async () => {
    const { key } = await echo();
    const text = Buffer.from("é漢😀;");
    let seq = 0;
    for (const byte of text) {
      seq += 1;
      c.input(key, seq, 1, Buffer.from([byte]));
    }
    await c.waitOutput(key, "é漢😀;", 5_000, "split UTF-8 reassembles");
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
  });

  test("IN-10 [M2 §8.1 O5] input reaches the PTY in input_seq order across many frames", async () => {
    const { key, stream } = await echo();
    let expected = "";
    for (let i = 1; i <= 300; i += 1) {
      const piece = `<${i}>`;
      expected += piece;
      c.input(key, i, 1, piece);
    }
    await c.waitOutput(key, "<300>", 10_000);
    assert.ok(stream.text.includes(expected), "O5: bytes appear in input_seq order");
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
  });
});
