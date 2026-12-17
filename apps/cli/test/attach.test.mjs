// `kairos session attach` against the scripted kairosd, whose lease table is
// kairosd's own (M4 section 6.4). Development evidence for M4-C15's CLI side;
// the gate rows run against real kairosd in cli-host.test.mjs.
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { cli, startFake } from "./fake-kairosd.mjs";

function sink() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  return { stream, text: () => Buffer.concat(chunks).toString() };
}

async function until(what, predicate, ms = 5_000) {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const attachArgs = (fake, key, extra = []) => ["session", "attach", key.session_id, "--epoch", String(key.runtime_epoch), "--support", fake.support, ...extra];

test("a read-only view shows retained and live output in order, and ends when the session exits", async (t) => {
  const fake = await startFake(t);
  const key = fake.seed();
  fake.emit(key, "before-attach\n");
  const out = sink();
  const stdin = new PassThrough();
  const running = cli(run, attachArgs(fake, key, ["--read-only"]), { stdin, stdout: out.stream });
  await until("retained output", () => out.text().includes("before-attach"));
  fake.emit(key, "live-1\n");
  fake.emit(key, "live-2\n");
  await until("live output", () => out.text().includes("live-2"));
  fake.exit(key, { exit_code: 0 });
  const r = await running;
  assert.equal(r.code, EXIT.ok, r.err);
  assert.equal(out.text(), "before-attach\nlive-1\nlive-2\n");
  assert.match(r.err, /session ended \(exited, exit 0\)/);
  stdin.end("ignored");
  assert.equal(fake.inputs.length, 0, "a read-only view sends no input");
});

test("the lease holder's piped input arrives once and in order; E_INPUT_WINDOW resends without duplicates; end of input detaches", async (t) => {
  const fake = await startFake(t);
  const key = fake.seed();
  fake.faults.windowRefusals = 1;
  const stdin = new PassThrough();
  const running = cli(run, attachArgs(fake, key), { stdin, stdout: sink().stream });
  await until("lease", () => fake.server.connections.size > 0);
  await new Promise((r) => setTimeout(r, 100));
  const big = Buffer.alloc(70_000, 0x61); // Over one 65,536 B payload, so it is two frames.
  stdin.write("echo one\n");
  stdin.write(big);
  stdin.end("echo two\n");
  const r = await running;
  assert.equal(r.code, EXIT.ok, r.err);
  assert.match(r.err, /input finished; detached/);
  const got = Buffer.concat(fake.inputs.map((i) => i.bytes));
  assert.deepEqual(got, Buffer.concat([Buffer.from("echo one\n"), big, Buffer.from("echo two\n")]));
  const seqs = fake.inputs.map((i) => i.seq);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1), "each input_seq accepted exactly once");
  assert.ok(fake.inputs.every((i) => i.bytes.length <= 65_536));
});

test("M4-C15 CLI side: a second view gets read-only without --takeover; with it, the first view is fenced and none of its later bytes arrive", async (t) => {
  const fake = await startFake(t);
  const key = fake.seed();
  const stdinA = new PassThrough();
  const a = cli(run, attachArgs(fake, key, ["--view-id", "view-a"]), { stdin: stdinA, stdout: sink().stream });
  await until("A connected", () => fake.server.connections.size === 1);
  await new Promise((r) => setTimeout(r, 100));
  stdinA.write("from-a-1\n");
  await until("A's input", () => fake.inputs.length === 1);

  const stdinB = new PassThrough();
  const b = cli(run, attachArgs(fake, key, ["--view-id", "view-b"]), { stdin: stdinB, stdout: sink().stream });
  await until("B connected", () => fake.server.connections.size === 2);
  await new Promise((r) => setTimeout(r, 100));
  stdinB.write("from-b-refused\n");
  await new Promise((r) => setTimeout(r, 50));
  // A read-only view ignores the end of piped input, so B is ended by closing its connection.
  const newest = [...fake.server.connections].sort((x, y) => y.id - x.id)[0];
  newest.socket.destroy();
  const rb = await b;
  assert.match(rb.err, /another view holds the input lease, so this view is read-only/);
  assert.match(rb.err, /read-only view: input is not sent/);

  const stdinC = new PassThrough();
  const c = cli(run, attachArgs(fake, key, ["--view-id", "view-c", "--takeover"]), { stdin: stdinC, stdout: sink().stream });
  await until("C connected", () => fake.server.connections.size === 2);
  await new Promise((r) => setTimeout(r, 100));
  const accepted = fake.inputs.length;
  stdinA.end("from-a-after-takeover\n");
  const ra = await a;
  assert.equal(ra.code, EXIT.refused);
  assert.match(ra.err, /input refused \(E_LEASE_FENCED\): another view took the input lease/);
  assert.equal(fake.inputs.length, accepted, "0 bytes from A after C's acquire");
  stdinC.end("from-c\n");
  const rc = await c;
  assert.equal(rc.code, EXIT.ok, rc.err);
  assert.deepEqual(fake.inputs.map((i) => i.bytes.toString()), ["from-a-1\n", "from-c\n"]);
});

test("attach to an unknown session is refused with the relayed code", async (t) => {
  const fake = await startFake(t);
  const r = await cli(run, ["session", "attach", "0190a8f2-1111-4222-8333-444455556666", "--epoch", "1", "--support", fake.support], { stdin: new PassThrough(), stdout: sink().stream });
  assert.equal(r.code, EXIT.refused);
  assert.match(r.err, /attach refused: E_SESSION_UNKNOWN/);
});

test("terminal.resync re-attaches after the last shown seq, so output resumes without repeats", async (t) => {
  const fake = await startFake(t);
  const key = fake.seed();
  const out = sink();
  const stdin = new PassThrough();
  const running = cli(run, attachArgs(fake, key, ["--read-only"]), { stdin, stdout: out.stream });
  await until("attached", () => fake.server.connections.size === 1);
  await new Promise((r) => setTimeout(r, 50));
  fake.emit(key, "a\n");
  await until("a", () => out.text() === "a\n");
  fake.event(key, "terminal.resync", { lost_from_seq: 2, lost_through_seq: 2, head_seq: 2 });
  fake.emit(key, "b\n");
  await until("b", () => out.text().includes("b\n"));
  fake.exit(key, {});
  const r = await running;
  assert.equal(r.code, EXIT.ok, r.err);
  assert.equal(out.text(), "a\nb\n");
  assert.match(r.err, /fell behind and missed output 2 to 2; attaching again/);
});

test("the connection closing ends the view with exit 5 and says the session keeps running", async (t) => {
  const fake = await startFake(t);
  const key = fake.seed();
  const running = cli(run, attachArgs(fake, key, ["--read-only"]), { stdin: new PassThrough(), stdout: sink().stream });
  await until("attached", () => fake.server.connections.size === 1);
  await new Promise((r) => setTimeout(r, 50));
  for (const c of fake.server.connections) c.socket.destroy();
  const r = await running;
  assert.equal(r.code, EXIT.unavailable);
  assert.match(r.err, /the session keeps running/);
});

function ttyStdin() {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  return stdin;
}

test("Ctrl-b then d detaches without touching the session, even split across chunks; bytes after the key are dropped", async (t) => {
  const fake = await startFake(t);
  const key = fake.seed();
  const stdin = ttyStdin();
  const running = cli(run, attachArgs(fake, key), { stdin, stdout: sink().stream });
  await until("attached", () => fake.server.connections.size === 1);
  await new Promise((r) => setTimeout(r, 100));
  stdin.write("echo a\n");
  await until("first input", () => fake.inputs.length === 1);
  stdin.write(Buffer.from([0x02])); // The prefix alone: nothing detaches, nothing is sent yet.
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fake.inputs.length, 1);
  stdin.write(Buffer.from([0x64, ...Buffer.from("dropped\n")])); // "d" completes the detach in a second chunk.
  const r = await running;
  assert.equal(r.code, EXIT.ok, r.err);
  assert.match(r.err, /detached; the session keeps running/);
  assert.deepEqual(Buffer.concat(fake.inputs.map((i) => i.bytes)).toString(), "echo a\n");
  fake.exit(key, {});
});

test("Ctrl-b Ctrl-b sends one literal Ctrl-b, Ctrl-b plus another key forwards both, and Ctrl-] still detaches", async (t) => {
  const fake = await startFake(t);
  const key = fake.seed();
  const stdin = ttyStdin();
  const running = cli(run, attachArgs(fake, key), { stdin, stdout: sink().stream });
  await until("attached", () => fake.server.connections.size === 1);
  await new Promise((r) => setTimeout(r, 100));
  stdin.write(Buffer.from([0x02, 0x02, 0x78, 0x02, 0x71])); // C-b C-b "x" C-b "q"
  await until("forwarded input", () => fake.inputs.length === 1);
  stdin.write(Buffer.from([0x1d]));
  const r = await running;
  assert.equal(r.code, EXIT.ok, r.err);
  assert.match(r.err, /detached; the session keeps running/);
  assert.deepEqual(Buffer.concat(fake.inputs.map((i) => i.bytes)), Buffer.from([0x02, 0x78, 0x02, 0x71]));
  fake.exit(key, {});
});
