// SC8 other-user drill self-tests. These run as the owner with no sudo, so
// they prove the drill's plumbing, never the refusal itself: that needs
// `sudo -v && node conformance/survival/sc8-other-user.mjs` by a human.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { runDrill } from "../../survival/sc8-other-user.mjs";

test("SC8 drill self-check: control and probe both connect as the owner, and the path is private", { timeout: 60_000 }, async () => {
  const record = await runDrill({ runner: "self" });
  assert.equal(record.verdict, "SELF-CHECK");
  assert.equal(record.control.attempt.status, 0);
  assert.equal(record.control.server_saw_connection, true, "the control server must see the connect");
  assert.equal(record.probe.attempt.status, 0, "the owner reaches its own socket");
  assert.deepEqual(record.probe.modes.map((m) => m.mode), ["755", "700", "700", "600"]);
  assert.equal(record.probe.owner_reconnected, true);
  assert.equal(existsSync(record.base), false, "the drill removes its temporary root");
});

test("SC8 drill without primed sudo reports ERROR, never PASS", { timeout: 60_000 }, async () => {
  // A user name that cannot exist makes sudo fail even when it is primed.
  const record = await runDrill({ user: "kai010-no-such-user" });
  assert.equal(record.verdict, "ERROR");
  assert.equal(existsSync(record.base), false);
});
