// KAI-094 lane A1 live proof, opt-in with KAIROS_TAILSCALE_LIVE=1. It needs a logged-in Tailscale
// with HTTPS certificates on. It publishes a throwaway loopback server through a real foreground
// `tailscale serve`, fetches it over https://<dns-name>:<port>/, opens a WebSocket upgrade through
// the same route, stops, and asserts `serve status --json` matches the snapshot taken before it
// started. It changes nothing else: no `serve reset`, `up`, `down`, `set`, `funnel`, or `cert`.
// Set KAIROS_TAILSCALE_LIVE_RECORD=<dir> to also save the serve config seen while running, for a
// fixture (it holds the real hostname: redact before committing).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { join } from "node:path";
import { test } from "node:test";
import { locateTailscale, nodeRunner, readServe, readStatus, startServe } from "@kairos/remote";

const LIVE = process.env.KAIROS_TAILSCALE_LIVE === "1";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const accept = (key) => createHash("sha1").update(key + WS_GUID).digest("base64");

/** One unmasked (server) or masked (client) binary frame with a payload under 126 bytes. */
function frame(payload, masked) {
  if (!masked) return Buffer.concat([Buffer.from([0x82, payload.length]), payload]);
  const mask = randomBytes(4);
  const body = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
  return Buffer.concat([Buffer.from([0x82, 0x80 | payload.length]), mask, body]);
}

/** Reads one small frame from `socket`, unmasking when needed. */
function readFrame(socket, initial = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    let buf = initial;
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      tryParse();
    };
    const tryParse = () => {
      if (buf.length < 2) return;
      const masked = (buf[1] & 0x80) !== 0;
      const len = buf[1] & 0x7f;
      const need = 2 + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      socket.off("data", onData);
      const opcode = buf[0] & 0x0f;
      let payload = buf.subarray(2 + (masked ? 4 : 0), need);
      if (masked) {
        const mask = buf.subarray(2, 6);
        payload = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
      }
      resolve({ opcode, payload });
    };
    socket.on("data", onData);
    socket.once("error", reject);
    tryParse();
  });
}

async function rawServeStatus(bin) {
  const result = await nodeRunner(bin.path, ["serve", "status", "--json"], { timeoutMs: 4_000, env: bin.env });
  assert.equal(result.code, 0, "serve status --json must succeed");
  return result.stdout.trim() === "" ? {} : JSON.parse(result.stdout);
}

test("live: foreground tailscale serve publishes HTTPS and WebSocket, then leaves serve status as it found it", { skip: !LIVE && "set KAIROS_TAILSCALE_LIVE=1", timeout: 90_000 }, async (t) => {
  const bin = await locateTailscale({ runner: nodeRunner, env: process.env, exists: existsSync });
  assert.ok(bin, "a working tailscale CLI");
  const status = await readStatus(bin, nodeRunner);
  assert.equal(status.backendState, "Running");
  assert.ok(status.dnsName && status.httpsEnabled, "MagicDNS name and HTTPS certificates");
  const host = status.dnsName;

  const before = await rawServeStatus(bin);
  const used = new Set((await readServe(bin, nodeRunner)).map((route) => route.httpsPort));
  const port = [8443, ...Array.from({ length: 16 }, (_, i) => 8444 + i)].find((p) => !used.has(p));
  assert.ok(port, "a free HTTPS port");

  // The throwaway backend: echoes the identity headers on GET, and speaks just enough RFC 6455
  // to answer one binary frame on an upgrade.
  const seen = { get: null, upgrade: null };
  const server = createServer((req, res) => {
    seen.get = req.headers;
    res.setHeader("content-type", "text/plain");
    res.end(`kairos-live ${req.url}`);
  });
  server.on("upgrade", async (req, socket, head) => {
    seen.upgrade = req.headers;
    const protocol = String(req.headers["sec-websocket-protocol"] ?? "").split(",")[0]?.trim();
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept(req.headers["sec-websocket-key"])}\r\n` +
        (protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : "") +
        "\r\n",
    );
    const { payload } = await readFrame(socket, head);
    socket.write(frame(Buffer.concat([Buffer.from("echo:"), payload]), false));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const target = `http://127.0.0.1:${server.address().port}`;

  // Prefer the system resolver (MagicDNS); fall back to this Mac's own tailnet IPv4 with the real
  // name kept for SNI and Host, so the check still exercises Serve's TLS and proxy.
  let pinned = null;
  try {
    await dnsLookup(host);
  } catch {
    pinned = status.tailscaleIps.find((ip) => ip.includes("."));
  }
  const lookup = pinned ? (_name, opts, cb) => (opts?.all ? cb(null, [{ address: pinned, family: 4 }]) : cb(null, pinned, 4)) : undefined;
  const reqOpts = { host, port, servername: host, ...(lookup ? { lookup } : {}) };

  const session = await startServe(bin, { httpsPort: port, target, spawn });
  let unexpectedExit = null;
  session.onExit((reason) => {
    unexpectedExit = reason;
  });
  const results = {};
  try {
    const during = await rawServeStatus(bin);
    if (process.env.KAIROS_TAILSCALE_LIVE_RECORD) writeFileSync(join(process.env.KAIROS_TAILSCALE_LIVE_RECORD, "serve-foreground.raw.json"), `${JSON.stringify(during, null, 2)}\n`);
    const routes = await readServe(bin, nodeRunner);
    assert.ok(routes.some((r) => r.foreground && r.httpsPort === port && r.target === target), "readServe lists our foreground route");

    // A second session on the same port is refused before anything is spawned.
    await assert.rejects(startServe(bin, { httpsPort: port, target, spawn }), { code: "E_PORT_IN_USE" });

    // HTTPS through Serve.
    const body = await new Promise((resolve, reject) => {
      const req = request({ ...reqOpts, path: "/hello", method: "GET" }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      });
      req.on("error", reject);
      req.end();
    });
    results.httpsStatus = body.status;
    assert.equal(body.status, 200);
    assert.equal(body.text, "kairos-live /hello");
    results.getLoginHeader = seen.get["tailscale-user-login"] !== undefined;
    results.getLoginMatchesOwner = seen.get["tailscale-user-login"] === status.ownerLogin;
    results.forwardedHost = seen.get["x-forwarded-host"] === `${host}:${port}` ? "dns:port" : seen.get["x-forwarded-host"] === host ? "dns" : "other";
    results.forwardedProto = seen.get["x-forwarded-proto"] ?? null;
    results.hostHeader = seen.get["host"] === `${host}:${port}` ? "dns:port" : seen.get["host"] === host ? "dns" : seen.get["host"]?.startsWith("127.0.0.1") ? "loopback" : "other";

    // WebSocket upgrade through Serve, with one frame each way.
    const key = randomBytes(16).toString("base64");
    const ws = await new Promise((resolve, reject) => {
      const req = request({
        ...reqOpts,
        path: "/ksp",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": key,
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Protocol": "kairos.ksp.v1, kairos.ticket.live-test",
          Origin: `https://${host}:${port}`,
        },
      });
      req.on("upgrade", async (res, socket, head) => {
        try {
          socket.write(frame(Buffer.from("ping"), true));
          const reply = await readFrame(socket, head);
          socket.destroy();
          resolve({ accept: res.headers["sec-websocket-accept"], protocol: res.headers["sec-websocket-protocol"], reply });
        } catch (error) {
          reject(error);
        }
      });
      req.on("response", (res) => reject(new Error(`upgrade answered ${res.statusCode} instead of 101`)));
      req.on("error", reject);
      req.end();
    });
    assert.equal(ws.accept, accept(key));
    assert.equal(ws.protocol, "kairos.ksp.v1");
    assert.equal(ws.reply.opcode, 2);
    assert.equal(ws.reply.payload.toString(), "echo:ping");
    results.websocket = "101 + binary frame round trip";
    results.upgradeLoginHeader = seen.upgrade["tailscale-user-login"] !== undefined;
    results.upgradeOriginKept = seen.upgrade["origin"] === `https://${host}:${port}`;
    results.upgradeProtocolsKept = seen.upgrade["sec-websocket-protocol"] === "kairos.ksp.v1, kairos.ticket.live-test";
  } finally {
    await session.stop();
    server.close();
    t.diagnostic(`live results (redacted): ${JSON.stringify({ port, resolvedVia: pinned ? "pinned-tailnet-ip" : "system-dns", ...results })}`);
  }
  assert.equal(unexpectedExit, null, "onExit stays quiet for an intentional stop");
  assert.deepEqual(await rawServeStatus(bin), before, "serve status is exactly as before the test");
  assert.ok(results.getLoginHeader, "Serve forwarded Tailscale-User-Login");
  assert.ok(results.getLoginMatchesOwner, "the forwarded login is this Mac's owner");
});
