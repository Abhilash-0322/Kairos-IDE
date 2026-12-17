// Strategy section 6.1, whois: a person's peer, a tagged peer, an unknown address, and input that
// must never reach the CLI as a flag.
import assert from "node:assert/strict";
import { test } from "node:test";
import { whois } from "@kairos/remote";
import { BREW, TIMED_OUT, exit, fakeRunner, fixture, ok } from "./helpers.mjs";

test("a person's peer (recorded): login and stable node ID", async () => {
  const { runner, calls } = fakeRunner({ "whois --json 100.64.0.3:51234": ok(fixture("whois-peer.json")) });
  assert.deepEqual(await whois(BREW, runner, "100.64.0.3:51234"), { login: "owner@example.com", nodeStableId: "nExample3CNTRL", tagged: false });
  assert.equal(calls[0].opts.timeoutMs, 4000);
});

test("a tagged peer has no login", async () => {
  const { runner } = fakeRunner({ "whois --json 100.64.0.9": ok(fixture("whois-tagged.json")) });
  assert.deepEqual(await whois(BREW, runner, "100.64.0.9"), { login: null, nodeStableId: "nExampleTagCNTRL", tagged: true });
});

test("an unknown peer is null", async () => {
  const { runner } = fakeRunner({ "whois --json 100.64.0.200": exit(1, "peer not found\n") });
  assert.equal(await whois(BREW, runner, "100.64.0.200"), null);
});

test("IPv6 forms are accepted; anything else is null without running the CLI", async () => {
  const { runner, calls } = fakeRunner({ "whois --json fd7a:115c:a1e0::3": ok(fixture("whois-peer.json")), "whois --json [fd7a:115c:a1e0::3]:443": ok(fixture("whois-peer.json")) });
  assert.ok(await whois(BREW, runner, "fd7a:115c:a1e0::3"));
  assert.ok(await whois(BREW, runner, "[fd7a:115c:a1e0::3]:443"));
  for (const bad of ["--help", "", "mac.example-tailnet.ts.net", "100.64.0.1; rm -rf /"]) assert.equal(await whois(BREW, runner, bad), null);
  assert.equal(calls.length, 2);
});

test("an unreachable daemon throws E_TAILSCALE_STOPPED", async () => {
  for (const answer of [TIMED_OUT, exit(1, "failed to connect to local tailscaled")]) {
    const { runner } = fakeRunner({ "whois --json 100.64.0.3": answer });
    await assert.rejects(whois(BREW, runner, "100.64.0.3"), { code: "E_TAILSCALE_STOPPED" });
  }
});
