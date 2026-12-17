// `kairos remote ...` (KAI-094 strategy section 4.4) against an in-process kairosd with a fake
// Tailscale adapter: status, enable, pair (waiting through a real phone pairing), devices,
// rename, revoke, disable, and that the pairing code never reaches the CLI journal.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, run, USAGE } from "@kairos/cli";
import { startDaemon } from "@kairos/kairosd";
import { client, socketPath } from "../../../services/kairosd/test/helpers.mjs";
import { fakeAdapter, http, ownSupport, webDevice, webDir } from "../../../services/kairosd/test/remote-helpers.mjs";

const opts = { timeout: 60_000 };

async function boot(t) {
  const support = ownSupport();
  const adapter = fakeAdapter();
  let parts = null;
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true,
    remoteAdapter: adapter.adapter,
    remoteWebDir: webDir(support),
    remoteProbe: async () => (await http(parts.service.gatewayPort, "GET", "/.well-known/kairos")).json?.environment_id ?? null,
    remoteSpawn: () => ({ on() {}, kill() {} }),
    testRemote: (p) => (parts = p),
  });
  t.after(async () => {
    daemon.stop();
    await daemon.stopped;
    rmSync(dirname(support), { recursive: true, force: true });
  });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  return { support, parts: () => parts };
}

async function cli(d, args, extra = {}) {
  let out = "";
  let err = "";
  const code = await run([...args, "--support", d.support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } }, ...extra });
  return { code, out, err };
}

test("kairos remote: usage lists every remote command", () => {
  for (const line of ["kairos remote status", "kairos remote enable", "kairos remote disable", "kairos remote pair", "kairos remote devices", "kairos remote revoke", "kairos remote rename"]) {
    assert.ok(USAGE.includes(line), line);
  }
});

test("kairos remote: status, enable, pair with a waiting phone, devices, rename, revoke, disable", opts, async (t) => {
  const d = await boot(t);
  const off = await cli(d, ["remote", "status"]);
  assert.equal(off.code, EXIT.ok, off.err);
  assert.match(off.out, /^remote {6}Off$/m);
  const enabled = await cli(d, ["remote", "enable", "--keep-awake"]);
  assert.equal(enabled.code, EXIT.ok, enabled.err);
  assert.match(enabled.out, /remote\.configure done/);
  for (let i = 0; i < 200; i += 1) {
    const s = await cli(d, ["remote", "status", "--json"]);
    if (JSON.parse(s.out).phase === "on") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const on = await cli(d, ["remote", "status"]);
  assert.match(on.out, /^remote {6}On · https:\/\/mac\.example-tailnet\.ts\.net:8443\/$/m);
  assert.match(on.out, /keep-awake on/);

  // pair prints the URL and code, then waits; a phone pairs through the gateway meanwhile.
  let printed = "";
  const pairing = run(["remote", "pair", "--access", "observe", "--support", d.support], {
    io: { out: (s) => { printed += s; }, err: () => {} },
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
  });
  while (!/Code: +([0-9A-Z]{4}-[0-9A-Z]{4})/.test(printed)) await new Promise((r) => setTimeout(r, 10));
  const code = /Code: +([0-9A-Z]{4}-[0-9A-Z]{4})/.exec(printed)[1];
  assert.match(printed, new RegExp(`https://mac\\.example-tailnet\\.ts\\.net:8443/pair#c=${code}`));
  const phone = await webDevice();
  const paired = await http(d.parts().service.gatewayPort, "POST", "/api/pair", { body: { code, public_key_jwk: phone.jwk, label: "Alex's iPhone" } });
  assert.equal(paired.status, 200, paired.text);
  assert.equal(await pairing, EXIT.ok);
  assert.match(printed, /Paired Alex's iPhone \(access observe, all projects\)/);

  const devices = await cli(d, ["remote", "devices", "--json"]);
  const [device] = JSON.parse(devices.out).devices;
  assert.equal(device.label, "Alex's iPhone");
  const renamed = await cli(d, ["remote", "rename", device.device_id, "Work phone"]);
  assert.equal(renamed.code, EXIT.ok, renamed.err);
  assert.match(renamed.out, /Work phone/);
  const revoked = await cli(d, ["remote", "revoke", device.device_id, "--reason", "lost"]);
  assert.equal(revoked.code, EXIT.ok, revoked.err);
  assert.equal(JSON.parse((await cli(d, ["remote", "devices", "--json"])).out).devices.length, 0);

  // KAI-159 (the maintainer, 2026-12-07): without --access a new pairing is operate.
  let printed2 = "";
  const pairing2 = run(["remote", "pair", "--support", d.support], {
    io: { out: (s) => { printed2 += s; }, err: () => {} },
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
  });
  while (!/Code: +([0-9A-Z]{4}-[0-9A-Z]{4})/.test(printed2)) await new Promise((r) => setTimeout(r, 10));
  const code2 = /Code: +([0-9A-Z]{4}-[0-9A-Z]{4})/.exec(printed2)[1];
  const phone2 = await webDevice();
  const paired2 = await http(d.parts().service.gatewayPort, "POST", "/api/pair", { body: { code: code2, public_key_jwk: phone2.jwk, label: "Second phone" } });
  assert.equal(paired2.status, 200, paired2.text);
  assert.equal(await pairing2, EXIT.ok);
  assert.match(printed2, /Paired Second phone \(access operate, all projects\)/);
  // The revoked phone and the second (operate) phone.
  assert.equal(JSON.parse((await cli(d, ["remote", "devices", "--all", "--json"])).out).devices.length, 2);

  // The code never reached the journal, though every other remote command did.
  const journal = join(d.support, "cli", "commands");
  const files = readdirSync(journal);
  const types = files.map((f) => JSON.parse(readFileSync(join(journal, f), "utf8")).type).sort();
  assert.deepEqual(types, ["device.revoke", "device.update", "remote.configure"]);
  for (const f of files) assert.ok(!readFileSync(join(journal, f), "utf8").includes(code) && !readFileSync(join(journal, f), "utf8").includes(code2), f);

  const disabled = await cli(d, ["remote", "disable"]);
  assert.equal(disabled.code, EXIT.ok, disabled.err);
});

test("kairos remote pair: Ctrl-C while waiting cancels the offer and exits 1 and says how to make a new one", opts, async (t) => {
  const d = await boot(t);
  await cli(d, ["remote", "enable"]);
  for (let i = 0; i < 200; i += 1) {
    if (JSON.parse((await cli(d, ["remote", "status", "--json"])).out).phase === "on") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  let errors = "";
  let waiting = false;
  const ctrlC = new AbortController();
  const pairing = run(["remote", "pair", "--support", d.support], {
    signal: ctrlC.signal,
    io: { out: (s) => { if (s.includes("Waiting")) waiting = true; }, err: (s) => { errors += s; } },
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
  });
  // Ctrl-C while waiting (the CLI maps SIGINT to this signal) cancels the offer.
  while (!waiting) await new Promise((r) => setTimeout(r, 10));
  ctrlC.abort();
  assert.equal(await pairing, EXIT.failed);
  assert.match(errors, /pairing cancelled/);
  const status = JSON.parse((await cli(d, ["remote", "devices", "--json"])).out);
  assert.deepEqual(status.offers, [], "the offer was cancelled");
});

test("kairos remote: usage errors exit 2", opts, async (t) => {
  const d = await boot(t);
  assert.equal((await cli(d, ["remote", "pair", "--access", "admin"])).code, EXIT.usage);
  assert.equal((await cli(d, ["remote", "enable", "--port", "70000"])).code, EXIT.usage);
  assert.equal((await cli(d, ["remote", "revoke"])).code, EXIT.usage);
  assert.equal((await cli(d, ["remote", "nope"])).code, EXIT.usage);
});
