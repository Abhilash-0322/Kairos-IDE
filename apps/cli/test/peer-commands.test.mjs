// `kairos peer ...` (KAI-193 lane L2, M21 section 6) against one in-process kairosd with a fake
// Tailscale adapter, a fake tailnet, a fake `gh api user` and a fake host key: usage, github,
// enable, list, a refused join and revoke, and disable. `--support` always precedes any `--`.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { EXIT, run, USAGE } from "@kairos/cli";
import { startDaemon } from "@kairos/kairosd";
import { client, socketPath } from "../../../services/kairosd/test/helpers.mjs";
import { fakeAdapter, http, ownSupport, webDir } from "../../../services/kairosd/test/remote-helpers.mjs";
import { fakeIdentity } from "../../../services/kairosd/test/peer-helpers.mjs";

const opts = { timeout: 60_000 };
const HOST = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001";

async function boot(t) {
  const support = ownSupport();
  const adapter = fakeAdapter();
  let parts = null;
  const gh = { user: { login: "fixture", id: 42 } };
  const identity = fakeIdentity(HOST);
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true,
    remoteAdapter: adapter.adapter,
    remoteWebDir: webDir(support),
    remoteProbe: async () => (await http(parts.service.gatewayPort, "GET", "/.well-known/kairos")).json?.environment_id ?? null,
    remoteSpawn: () => ({ on() {}, kill() {} }),
    testRemote: (p) => (parts = p),
    peerIdentity: () => identity,
    peerGithub: { user: async () => { if (gh.user === null) throw Object.assign(new Error("signed out"), { code: "E_GH_AUTH" }); return gh.user; } },
    peerTailnet: { read: async () => ({ state: "running", note: null, tailnet: { backendState: "Running", devices: [] } }) },
    peerProbe: async () => null,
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
  return { support, gh };
}

async function cli(d, args) {
  let out = "";
  let err = "";
  const code = await run([...args, "--support", d.support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err };
}

test("kairos peer: usage lists every peer command", () => {
  for (const line of ["kairos peer list", "kairos peer enable", "kairos peer keep-evidence", "kairos peer github", "kairos peer join", "kairos peer approve", "kairos peer deny", "kairos peer revoke"]) {
    assert.ok(USAGE.includes(line), line);
  }
});

test("kairos peer: github, enable, list, refused join and revoke, disable", opts, async (t) => {
  const d = await boot(t);
  d.gh.user = null;
  const out = await cli(d, ["peer", "github"]);
  assert.equal(out.code, EXIT.ok, out.err);
  assert.match(out.out, /Sign in to GitHub/);
  const refused = await cli(d, ["peer", "enable"]);
  assert.notEqual(refused.code, EXIT.ok);
  assert.match(refused.err, /E_GH_AUTH|Sign in to GitHub|gh auth login/);

  d.gh.user = { login: "fixture", id: 42 };
  const signedIn = await cli(d, ["peer", "github", "--json"]);
  assert.equal(signedIn.code, EXIT.ok, signedIn.err);
  assert.deepEqual(JSON.parse(signedIn.out).github, { state: "signed_in", login: "fixture", user_id: 42, guidance: null });
  const enabled = await cli(d, ["peer", "enable"]);
  assert.equal(enabled.code, EXIT.ok, enabled.err);
  assert.match(enabled.out, /peer\.configure done/);
  const list = await cli(d, ["peer", "list", "--json"]);
  assert.equal(list.code, EXIT.ok, list.err);
  const body = JSON.parse(list.out);
  assert.equal(body.sync.enabled, true);
  assert.deepEqual(body.members.map((m) => [m.host_id, m.self]), [[HOST, true]]);
  const text = await cli(d, ["peer", "list"]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.match(text.out, /sync/i);
  assert.match(text.out, /fixture/);

  const join = await cli(d, ["peer", "join", "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002"]);
  assert.notEqual(join.code, EXIT.ok, "no such Mac on the tailnet");
  const self = await cli(d, ["peer", "revoke", HOST]);
  assert.notEqual(self.code, EXIT.ok, "a Mac cannot revoke itself");
  const missing = await cli(d, ["peer", "approve"]);
  assert.equal(missing.code, EXIT.usage);

  const keep = await cli(d, ["peer", "keep-evidence", "on"]);
  assert.equal(keep.code, EXIT.ok, keep.err);
  const after = JSON.parse((await cli(d, ["peer", "list", "--json"])).out).sync;
  assert.equal(after.keep_all_evidence, true);
  assert.equal(after.enabled, true, "a keep_all_evidence patch leaves sync.enabled alone");
  assert.match((await cli(d, ["peer", "list"])).out, /^evidence {4}keep all$/m);
  assert.equal((await cli(d, ["peer", "keep-evidence", "maybe"])).code, EXIT.usage);

  const disabled = await cli(d, ["peer", "disable"]);
  assert.equal(disabled.code, EXIT.ok, disabled.err);
  assert.equal(JSON.parse((await cli(d, ["peer", "list", "--json"])).out).sync.enabled, false);
});
