#!/usr/bin/env node
// QA for M12 remote access, end to end, on a throwaway kairosd (KAI-094 lane A2).
//
// One command walks a phone's whole path against the real gateway, with a fake Tailscale adapter
// standing in for tailscaled (strategy section 6.1), so it runs on any Mac without touching the
// real tailnet or `tailscale serve`:
//   kairos remote enable → the gateway listens on 127.0.0.1 and the fake Serve publishes it
//   kairos remote pair --no-wait → a URL and a one-time code
//   POST /api/pair with a WebCrypto P-256 key (what the PWA does)
//   POST /api/challenge, sign it, POST /api/ticket
//   GET /ksp WebSocket with the ticket, KSP hello role remote, remote.whoami
//   observe: project.list and task.get answer; task.update is refused with E_ACCESS_LEVEL
//   kairos remote revoke → connection.error E_DEVICE_REVOKED and close 4401, timed
//   kairos remote disable → the route and the gateway are gone
//
// It never touches real Kairos data: the root must be under a temp or scratchpad folder.
//
//   pnpm exec tsc -b services/kairosd apps/cli
//   node scripts/qa/remote-access-e2e.mjs [--root <dir>] [--keep]
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { rootProblem } from "./scoped-data-e2e.mjs";

const here = new URL(".", import.meta.url);
const { values } = parseArgs({ options: { root: { type: "string" }, keep: { type: "boolean", default: false } } });
const root = values.root ?? mkdtempSync(join(tmpdir(), "kd-qa-remote-"));
const problem = rootProblem(root);
if (problem !== null) {
  console.error(`refusing: ${problem}`);
  process.exit(2);
}

const { startDaemon } = await import(new URL("../../services/kairosd/dist/daemon.js", here).href);
const { run } = await import(new URL("../../apps/cli/dist/index.js", here).href);
const { client, socketPath } = await import(new URL("../../services/kairosd/test/helpers.mjs", here).href);
const { seedIdentityStore } = await import(new URL("../../services/kairosd/test/identity-store.mjs", here).href);
const h = await import(new URL("../../services/kairosd/test/remote-helpers.mjs", here).href);

const support = join(root, "s");
let failures = 0;
const step = (ok, text, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${text}${detail ? `  (${detail})` : ""}`);
};
async function cli(args) {
  let out = "";
  let err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err };
}

const seed = await seedIdentityStore(support, { tasks: 2 });
const adapter = h.fakeAdapter();
let parts = null;
const daemon = await startDaemon({
  support, supportOverridden: true, version: "qa", strictKsp: true, testNoContextWatch: true,
  remoteAdapter: adapter.adapter,
  remoteWebDir: h.webDir(root),
  remoteProbe: async () => (await h.http(parts.service.gatewayPort, "GET", "/.well-known/kairos")).json?.environment_id ?? null,
  remoteSpawn: () => ({ on() {}, kill() {} }),
  testRemote: (p) => (parts = p),
});
try {
  const token = client.readToken(support);
  for (const deadline = Date.now() + 15_000; ;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  console.log(`kairosd ready at ${support}`);

  step((await cli(["remote", "enable"])).code === 0, "kairos remote enable");
  let status;
  for (let i = 0; i < 200; i += 1) {
    status = JSON.parse((await cli(["remote", "status", "--json"])).out);
    if (status.phase === "on") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  step(status.phase === "on" && status.url === `https://${h.DNS}:8443/`, "remote is on and published", status.url ?? status.phase);
  const port = parts.service.gatewayPort;
  step(adapter.s.routes.length === 1 && adapter.s.routes[0].target === `http://127.0.0.1:${port}`, "fake Serve route points at the loopback gateway", `127.0.0.1:${port}`);

  const pair = await cli(["remote", "pair", "--access", "observe", "--no-wait", "--json"]);
  const offer = JSON.parse(pair.out);
  step(pair.code === 0 && /^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(offer.code), "kairos remote pair prints a code and URL", offer.pair_url);
  const phone = await h.webDevice();
  const paired = await h.http(port, "POST", "/api/pair", { body: { code: offer.code, public_key_jwk: phone.jwk, label: "QA phone" } });
  step(paired.status === 200 && paired.json.access === "observe", "POST /api/pair with a WebCrypto key", `device ${paired.json?.device_id}`);
  const device = { ...phone, device_id: paired.json.device_id };
  const unpaired = await h.http(port, "POST", "/api/challenge", { body: { device_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708100" } });
  step(unpaired.status === 401, "an unpaired device gets no challenge", String(unpaired.status));

  const ticket = await h.ticketFor(port, device);
  step(typeof ticket === "string" && ticket.length === 43, "challenge signed, ticket issued");
  const ws = await h.wsConnect(port, { ticket });
  step(ws.protocol === "kairos.ksp.v1", "WebSocket upgrade selects kairos.ksp.v1");
  const hello = await ws.hello(ticket);
  step(hello.ok === true, "KSP hello with role remote and the ticket");
  const who = await ws.request("remote.whoami", {});
  step(who.body?.device_id === device.device_id && who.body.access === "observe", "remote.whoami names this device", who.body?.access);
  const projects = await ws.request("project.list", { cursor: null, limit: 100 });
  step(projects.ok && projects.body.projects.length === seed.projects.length, "observe: project.list answers", `${projects.body?.projects?.length} projects`);
  const task = await ws.request("task.get", { task_id: seed.tasks[0].task_id });
  step(task.ok, "observe: task.get answers");
  const refused = await ws.request("task.update", { command_id: h.cmd().command_id, task_id: seed.tasks[0].task_id, expected_revision: 0, title: "from a phone" });
  step(refused.error?.code === "E_ACCESS_LEVEL", "observe: task.update is refused", refused.error?.code);
  const stillThere = await ws.request("task.get", { task_id: seed.tasks[0].task_id });
  step(stillThere.ok, "the connection stays after a refusal");

  const started = performance.now();
  const revoke = await cli(["remote", "revoke", device.device_id, "--reason", "qa"]);
  const code = await ws.closed;
  const ms = Math.round(performance.now() - started);
  step(revoke.code === 0, "kairos remote revoke");
  step(code === 4401 && ws.messages.some((m) => m.type === "connection.error" && m.body.code === "E_DEVICE_REVOKED"), "live socket got E_DEVICE_REVOKED and close 4401", `${ms} ms`);
  step(ms < 1_000, "revocation closed the socket within 1 s", `${ms} ms`);
  const after = await h.http(port, "POST", "/api/challenge", { body: { device_id: device.device_id } });
  step(after.status === 401 && after.json.error.code === "E_DEVICE_REVOKED", "a revoked device gets no new challenge");

  step((await cli(["remote", "disable"])).code === 0, "kairos remote disable");
  for (let i = 0; i < 200 && JSON.parse((await cli(["remote", "status", "--json"])).out).phase !== "off"; i += 1) await new Promise((r) => setTimeout(r, 25));
  step(adapter.s.routes.length === 0 && parts.service.gatewayPort === null, "route and gateway are gone");
} finally {
  daemon.stop();
  await daemon.stopped;
  if (!values.keep) rmSync(root, { recursive: true, force: true });
}
console.log(failures === 0 ? "remote-access-e2e: all steps passed" : `remote-access-e2e: ${failures} step(s) failed`);
process.exit(failures === 0 ? 0 : 1);
