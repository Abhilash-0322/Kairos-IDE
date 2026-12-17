// KAI-194: the fake pty hosts must never bind a socket outside a fresh mkdtemp directory.
// Exercises the guard in-process only; never spawns a host fixture.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { assertSafeEndpoint, fixtureArg, fixtureEndpoint } from "./fixtures/fixture-args.mjs";

const argv = (...rest) => [process.execPath, "/x/gate-host.mjs", ...rest];

test("KAI-194: a missing --endpoint is refused instead of falling back to argv[0] (the node binary)", () => {
  assert.throws(() => fixtureArg("--endpoint", argv()), /--endpoint <value> is required/);
  assert.throws(() => fixtureArg("--endpoint", argv("--endpoint")), /required/);
  assert.throws(() => fixtureArg("--endpoint", argv("--endpoint", "--token-file", "t")), /required/);
  assert.throws(() => fixtureEndpoint(argv()), /required/);
});

test("KAI-194: a socket inside the Node install is refused", () => {
  const bin = dirname(process.execPath);
  for (const endpoint of [process.execPath, join(bin, "pty.sock"), join(dirname(bin), "lib", "pty.sock")]) {
    assert.throws(() => assertSafeEndpoint(endpoint), /inside the Node install/, endpoint);
  }
  // Even when the temp root is (mis)set to the Node install, the install check wins.
  assert.throws(() => assertSafeEndpoint(join(bin, "x", "pty.sock"), { tempRoot: dirname(bin) }), /inside the Node install/);
});

test("KAI-194: a socket must sit in a fresh mkdtemp directory under the temp root", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const good = join(dir, "s", "run", "pty.sock");
  assert.equal(fixtureEndpoint(argv("--endpoint", good, "--token-file", "t")), good);
  assert.throws(() => assertSafeEndpoint(join(tmpdir(), "pty.sock")), /fresh mkdtemp directory/);
  assert.throws(() => assertSafeEndpoint("/Users/nobody/pty.sock"), /fresh mkdtemp directory/);
});
