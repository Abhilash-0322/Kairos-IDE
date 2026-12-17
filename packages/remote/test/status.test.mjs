// Strategy section 6.1, readStatus: every recorded and hand-crafted node state maps to the
// fields preflight needs, IDs keep every digit, and CLI failures become fixed error codes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteError, parseStatus, quoteBigIntegers, readStatus } from "@kairos/remote";
import { APP, BREW, TIMED_OUT, exit, fakeRunner, fixture, ok } from "./helpers.mjs";

const read = (name) => parseStatus(fixture(name));

test("Running (recorded): name, IPs, MagicDNS, HTTPS, owner, version", () => {
  assert.deepEqual(read("status-running.json"), {
    backendState: "Running",
    online: true,
    dnsName: "mac.example-tailnet.ts.net",
    tailscaleIps: ["100.64.0.1", "fd7a:115c:a1e0::1"],
    magicDnsEnabled: true,
    certDomains: ["mac.example-tailnet.ts.net"],
    httpsEnabled: true,
    tagged: false,
    ownerLogin: "owner@example.com",
    tailnetName: "owner@example.com",
    version: "1.96.4-t41cb72f27",
    health: [],
  });
});

test("NeedsLogin: no name, no IPs, no owner, and the auth key in health is redacted", () => {
  const status = read("status-needs-login.json");
  assert.equal(status.backendState, "NeedsLogin");
  assert.equal(status.online, false);
  assert.equal(status.dnsName, null);
  assert.deepEqual(status.tailscaleIps, []);
  assert.equal(status.ownerLogin, null);
  assert.equal(status.tailnetName, null);
  assert.equal(status.httpsEnabled, false);
  assert.equal(status.health.length, 1);
  assert.doesNotMatch(status.health[0], /EXAMPLE-not-a-real-key/);
  assert.match(status.health[0], /tskey-\[redacted\]/);
});

test("Stopped and NeedsMachineAuth keep their backend state and report offline", () => {
  for (const [name, state] of [["status-stopped.json", "Stopped"], ["status-needs-machine-auth.json", "NeedsMachineAuth"]]) {
    const status = read(name);
    assert.equal(status.backendState, state);
    assert.equal(status.online, false);
    assert.equal(status.ownerLogin, "owner@example.com");
  }
});

test("MagicDNS off and HTTPS off", () => {
  const dnsOff = read("status-magicdns-off.json");
  assert.equal(dnsOff.magicDnsEnabled, false);
  assert.equal(dnsOff.httpsEnabled, false);
  const httpsOff = read("status-https-off.json");
  assert.equal(httpsOff.magicDnsEnabled, true);
  assert.deepEqual(httpsOff.certDomains, []);
  assert.equal(httpsOff.httpsEnabled, false);
});

test("the https capability alone counts as HTTPS on (cert domains not filled yet)", () => {
  const status = read("status-https-cap-only.json");
  assert.deepEqual(status.certDomains, []);
  assert.equal(status.httpsEnabled, true);
});

test("tagged node", () => {
  const status = read("status-tagged.json");
  assert.equal(status.tagged, true);
  assert.equal(status.ownerLogin, "tagged-devices");
});

test("a UserID above 2^53 finds its own user, not the one its rounded value names", () => {
  const raw = fixture("status-big-userid.json");
  // The trap is real: a plain JSON.parse picks the other user.
  const naive = JSON.parse(raw);
  assert.equal(naive.User[String(naive.Self.UserID)].LoginName, "someone-else@example.com");
  assert.equal(parseStatus(raw).ownerLogin, "owner@example.com");
});

test("quoteBigIntegers leaves strings, safe numbers, and decimals alone", () => {
  assert.equal(quoteBigIntegers('{"a":9007199254740993,"b":"9007199254740993","c":12,"d":-1.5e3,"e":"x\\"9007199254740993"}'),
    '{"a":"9007199254740993","b":"9007199254740993","c":12,"d":-1.5e3,"e":"x\\"9007199254740993"}');
  assert.equal(quoteBigIntegers("[-9007199254740993, 9007199254740991]"), '["-9007199254740993", 9007199254740991]');
});

test("health lines are redacted", () => {
  const [line] = read("status-health.json").health;
  assert.doesNotMatch(line, /feedc0ffee|s3cret/);
});

test("readStatus runs `status --json` with a 4 s timeout and the binary's env", async () => {
  const { runner, calls } = fakeRunner({ "status --json": ok(fixture("status-running.json")) });
  const status = await readStatus(APP, runner);
  assert.equal(status.backendState, "Running");
  assert.deepEqual(calls[0], { file: APP.path, args: ["status", "--json"], opts: { timeoutMs: 4000, env: { TAILSCALE_BE_CLI: "1" } } });
});

test("daemon not running, a hang, or a spawn failure is E_TAILSCALE_STOPPED", async () => {
  const cases = [
    exit(1, "failed to connect to local tailscaled; it doesn't appear to be running (sudo systemctl start tailscaled ?)\n"),
    TIMED_OUT,
    { code: null, stdout: "", stderr: "Error: spawn /opt/homebrew/bin/tailscale ENOENT", timedOut: false },
    ok("not json"),
  ];
  for (const answer of cases) {
    const { runner } = fakeRunner({ "status --json": answer });
    await assert.rejects(readStatus(BREW, runner), (error) => error instanceof RemoteError && error.code === "E_TAILSCALE_STOPPED");
  }
});

test("an unrecognized failure keeps only redacted output in details", async () => {
  const { runner } = fakeRunner({ "status --json": exit(2, "weird failure near tskey-auth-EXAMPLE-not-a-real-key") });
  await assert.rejects(readStatus(BREW, runner), (error) => {
    assert.equal(error.code, "E_TAILSCALE_STOPPED");
    assert.doesNotMatch(JSON.stringify(error.details), /EXAMPLE-not-a-real-key/);
    assert.doesNotMatch(error.message, /tskey/);
    return true;
  });
});
