// KAI-193 lane L2 test fixtures: a fake host key shaped like L1's HostKey (P-256, ES256 IEEE
// P1363 base64url signatures, RFC 7638 thumbprint), never a Keychain key.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ksp } from "@kairos/ksp";
import { startDaemon } from "../dist/daemon.js";
import { newNonce, peerJoinMessage, peerTicketMessage } from "../dist/remote/peer/crypto.js";
import { wellKnownHost } from "../dist/remote/peer/discovery.js";
import { WebSocketTransport } from "../dist/remote/peer/links.js";
import { client, socketPath } from "./helpers.mjs";
import { OWNER, cmd, fakeAdapter, http, ownSupport, pairDevice, ticketFor, webDir } from "./remote-helpers.mjs";

export function fakeHostKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { kty, crv, x, y } = publicKey.export({ format: "jwk" });
  const jwk = { kty, crv, x, y };
  return {
    sign: (data) => sign("sha256", typeof data === "string" ? Buffer.from(data, "utf8") : data, { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url"),
    publicJwk: () => jwk,
    thumbprint: () => createHash("sha256").update(`{"crv":"${crv}","kty":"${kty}","x":"${x}","y":"${y}"}`).digest("base64url"),
  };
}

/** A host identity with a key that can be replaced (rejoining after a revocation). */
export function fakeIdentity(hostId) {
  let key = fakeHostKey();
  return { hostId: () => hostId, key: () => key, rotateKey: async () => (key = fakeHostKey()) };
}

/**
 * The identity daemon.ts builds from L1's engine, over L1's real host-key code (loadHostKey,
 * rotateHostKey) with its in-memory key store instead of the Keychain.
 */
export async function engineBackedIdentity(hostId) {
  const { loadHostKey, rotateHostKey, memoryKeyStore } = await import("../dist/sync/host-key.js");
  const store = memoryKeyStore();
  let key = await loadHostKey(hostId, store);
  return { store, hostId: () => hostId, key: () => key, rotateKey: async () => (key = await rotateHostKey(hostId, store)) };
}

// ---- Gateway harness: in-process kairosd "Macs" on a fake tailnet ----

/** Every booted Mac, by its MagicDNS name, so probes and routes find each other's gateway port. */
export function tailnet() {
  const macs = new Map();
  const headersFor = (dns) => ({ "x-forwarded-host": `${dns}:8443`, "tailscale-user-login": OWNER });
  return {
    macs,
    headersFor,
    routeFor: (origin) => {
      const dns = new URL(origin).hostname;
      const port = macs.get(dns)?.port() ?? 1;
      return { origin, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ksp`, headers: headersFor(dns) };
    },
    probe: async (origin) => {
      const dns = new URL(origin).hostname;
      const port = macs.get(dns)?.port();
      if (!port) return null;
      const res = await http(port, "GET", "/.well-known/kairos", { headers: { host: `${dns}:8443`, "tailscale-user-login": OWNER } }).catch(() => null);
      return res?.status === 200 ? wellKnownHost(res.json) : null;
    },
    /** A TailnetSource listing every other booted Mac as an online macOS desktop. */
    source: (selfDns) => ({
      read: async () => ({
        state: "running", note: null,
        tailnet: { backendState: "Running", devices: [...macs.keys()].map((dns, i) => ({ id: `n${i}`, name: dns.split(".")[0], dnsName: dns, os: "macOS", desktop: true, online: macs.get(dns).online, self: dns === selfDns, lastSeen: null, tailscaleIps: [] })) },
      }),
    }),
  };
}

export async function bootMac(t, net, { name, hostId, github = { login: "fixture", id: 42 } }) {
  const dns = `${name}.example-tailnet.ts.net`;
  const support = ownSupport();
  const adapter = fakeAdapter();
  adapter.s.status = { ...adapter.s.status, dnsName: dns, certDomains: [dns] };
  const identity = await engineBackedIdentity(hostId);
  let parts = null;
  let peer = null;
  const gh = { user: github };
  const traces = [];
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true,
    echo: (line) => traces.push(JSON.parse(line)),
    testCoreAgentCall: async () => ({ atoms: [], activity: "x", title: "t", summary: "s", priority: "medium", agent_title: "a", agent_description: "d", agent_role: "engineering", plan_what: "", plan_why: "", plan_how: "", agents: [] }),
    remoteAdapter: adapter.adapter,
    remoteWebDir: webDir(support),
    remoteProbe: async () => {
      const port = parts?.service.gatewayPort;
      if (!port) return null;
      return (await http(port, "GET", "/.well-known/kairos", { headers: { host: `${dns}:8443`, "tailscale-user-login": OWNER } })).json?.environment_id ?? null;
    },
    remoteSpawn: () => ({ on() {}, kill() {} }),
    testRemote: (p) => (parts = p),
    peerIdentity: () => identity,
    peerGithub: { user: async () => { if (gh.user === null) throw Object.assign(new Error("signed out"), { code: "E_GH_AUTH" }); return gh.user; } },
    peerTailnet: net.source(dns),
    peerProbe: net.probe,
    peerRouteFor: net.routeFor,
    testPeer: (p) => (peer = p),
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
  const desk = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await desk.hello({ token, role: "desktop", capabilities: ["event.push"] })).ok, true);
  t.after(async () => {
    desk.close();
    daemon.stop();
    await daemon.stopped;
    rmSync(dirname(support), { recursive: true, force: true });
  });
  const mac = {
    support, name, dns, hostId, identity, gh, traces, desk, online: true,
    port: () => parts?.service.gatewayPort ?? null,
    peer: () => peer,
    remoteStore: () => parts.store,
    call: (type, body = {}) => desk.request(type, body),
    ok: async (type, body = {}) => {
      const res = await desk.request(type, body);
      assert.equal(res.ok, true, `${type}: ${JSON.stringify(res.error)}`);
      return res.body;
    },
    headers: () => ({ host: `${dns}:8443`, "tailscale-user-login": OWNER, origin: `https://${dns}:8443` }),
  };
  net.macs.set(dns, mac);
  return mac;
}

export async function until(what, check, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

export async function syncOn(mac) {
  const body = await mac.ok("peer.configure", cmd({ enabled: true }));
  assert.equal(body.sync.enabled, true);
  await until(`${mac.name} remote on`, async () => (await mac.ok("remote.status")).phase === "on");
  return body;
}

/** A peer ticket the way the dialer earns one, for raw tests of the gateway. */
export async function peerTicket(member, joiner) {
  const origin = `https://${member.dns}:8443`;
  const challenge = await http(member.port(), "POST", "/api/peer/challenge", { headers: member.headers(), body: { host_id: joiner.hostId } });
  if (challenge.status !== 200) return { status: challenge.status, json: challenge.json };
  const signature = joiner.identity.key().sign(peerTicketMessage(origin, joiner.hostId, challenge.json.challenge));
  return http(member.port(), "POST", "/api/peer/ticket", { headers: member.headers(), body: { host_id: joiner.hostId, challenge: challenge.json.challenge, signature } });
}

/** A KSP client on a Mac's real gateway, checking every message it receives like the local one does. */
async function gatewayClient(mac, ticket, { role, strict }) {
  // Node's WebSocket sets its own Host, so name the Mac as Tailscale Serve does, in x-forwarded-host.
  const { host, ...headers } = mac.headers();
  const ws = new WebSocket(`ws://127.0.0.1:${mac.port()}/ksp`, { protocols: ["kairos.ksp.v1", `kairos.ticket.${ticket}`], headers: { ...headers, "x-forwarded-host": host } });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error(`the gateway refused a ${role} socket`)), { once: true });
  });
  const c = new ksp.KspClient(new WebSocketTransport(ws), { strict });
  const hello = await c.hello({ token: ticket, role, capabilities: [] });
  assert.equal(hello.ok, true, JSON.stringify(hello.error));
  return c;
}

/** Joins `mac`'s peer set as another Mac, approved on `mac`; returns a function that opens a role `peer` client. */
export async function approvedPeer(mac, hostId) {
  const joiner = { hostId, identity: await engineBackedIdentity(hostId) };
  const key = joiner.identity.key();
  const nonce = newNonce();
  const join = await http(mac.port(), "POST", "/api/peer/join", { headers: mac.headers(), body: {
    host_id: hostId, label: "Peer", public_key_jwk: key.publicJwk(), github_user_id: mac.gh.user.id, nonce,
    signature: key.sign(peerJoinMessage(`https://${mac.dns}:8443`, hostId, mac.gh.user.id, nonce, key.thumbprint())),
  } });
  assert.equal(join.status, 200, join.text);
  await mac.ok("peer.join_approve", cmd({ join_id: join.json.join_id }));
  return async ({ strict = true } = {}) => {
    const ticket = await peerTicket(mac, joiner);
    assert.equal(ticket.status, 200, JSON.stringify(ticket.json));
    return gatewayClient(mac, ticket.json.ticket, { role: "peer", strict });
  };
}

/** Pairs a phone with `mac`, which must be named "mac" (pairing signs remote-helpers' ORIGIN); returns a function that opens a role `remote` client. */
export async function pairedPhone(mac) {
  const device = await pairDevice(mac.port(), mac.remoteStore(), { access: "operate" });
  return async ({ strict = true } = {}) => gatewayClient(mac, await ticketFor(mac.port(), device), { role: "remote", strict });
}
