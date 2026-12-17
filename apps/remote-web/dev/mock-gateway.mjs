// A fake remote gateway plus a fake kairosd behind it, for the PWA's tests
// and its dev mode (KAI-094 lane C). It speaks strategy 6.4 the way lane A2
// specifies it: Host and Origin filters, POST /api/pair, /api/challenge,
// /api/ticket with an independent P-256 signature check, and /ksp as a
// WebSocket carrying real KSP frames (the @kairos/ksp codec). Behind that it
// keeps a small in-memory world: one project, three tasks, attention records,
// an event log with cursors, and terminals with snapshots, leases, and echo.
//
// Not the real gateway: no owner-login filter (the browser cannot send
// Tailscale headers), no rate limiting beyond a per-offer try count, and the
// world is fixed. Run it with `pnpm --filter @kairos/remote-web run mock`
// after `vite build`, then open the printed pair URL.
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { BIN, FRAME_BINARY, FrameDecoder, encodeBinary, encodeControl, parseBinary, parseControlBody } from "@kairos/ksp/browser";
import { acceptUpgrade } from "./ws-server.mjs";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const nowIso = (ms = Date.now()) => new Date(ms).toISOString();
const uuid = () => webcrypto.randomUUID();

export const MOCK_IDS = {
  project: "0193a6f0-0000-7000-8000-000000000001",
  tasks: ["0193a6f0-0000-7000-8000-0000000000a1", "0193a6f0-0000-7000-8000-0000000000a2", "0193a6f0-0000-7000-8000-0000000000a3"],
  agents: ["0193a6f0-0000-7000-8000-0000000000b1", "0193a6f0-0000-7000-8000-0000000000b2", "0193a6f0-0000-7000-8000-0000000000b3"],
  sessions: ["0193a6f0-0000-7000-8000-0000000000c1", "0193a6f0-0000-7000-8000-0000000000c2", "0193a6f0-0000-7000-8000-0000000000c3"],
  attention: ["0193a6f0-0000-7000-8000-0000000000d1", "0193a6f0-0000-7000-8000-0000000000d3"],
};

function status(state, activity, minutesAgo, extra = {}) {
  const at = nowIso(Date.now() - minutesAgo * 60_000);
  return { state, activity, source: "hook", channel: "claude-hooks", since: at, confirmed_at: at, stale: false, provider_state: null,
    corroboration: "not_required", ended: null, exit_code: null, completion: null, wait_reason: state === "waiting_input" ? "turn_end" : null, ...extra };
}

function attention(id, taskIndex, kind, summary, minutesAgo) {
  const at = nowIso(Date.now() - minutesAgo * 60_000);
  return { attention_id: id, scope: "agent", agent_id: MOCK_IDS.agents[taskIndex], task_id: MOCK_IDS.tasks[taskIndex], session_id: MOCK_IDS.sessions[taskIndex],
    host_session_id: null, runtime_id: null, kind, reason: null, dedupe_key: `${kind}:${id}`, summary, raise_count: 1, updated_at: at, source: "hook",
    channel: "claude-hooks", raised_at: at, observed_at: at, status_event_seq: 1, completion_id: null, acknowledged_at: null, resolved_at: null, resolution: null };
}

function makeWorld() {
  const tasks = [
    { title: "Tailscale remote access", status: "in-progress", provider: "claude", st: status("waiting_approval", "known", 3) },
    { title: "Phone PWA for remote access", status: "in-progress", provider: "codex", st: status("running", "output_recent", 1) },
    { title: "M12 docs sweep", status: "qa", provider: "claude", st: status("completed", "known", 42, { completion: { completion_id: uuid(), verified: true } }) },
  ].map((t, i) => ({
    task_id: MOCK_IDS.tasks[i], project_id: MOCK_IDS.project, title: t.title, status: t.status, order_key: `a${i}`, revision: 1,
    agents: [{ agent_id: MOCK_IDS.agents[i], task_id: MOCK_IDS.tasks[i], provider: t.provider, provider_session_id: null,
      runtime: { session_id: MOCK_IDS.sessions[i], runtime_epoch: 1 }, status: t.st, attention: [], latest_completion: null, status_runtime: null }],
    attention: [],
  }));
  tasks[0].agents[0].attention.push(attention(MOCK_IDS.attention[0], 0, "waiting_approval", "Run `pnpm run ci:quick` in the lane worktree? It takes the heavy lock for about 12 minutes.", 3));
  tasks[2].agents[0].attention.push(attention(MOCK_IDS.attention[1], 2, "completed", "Updated docs/modules/m12-remote.md and two diagrams; verified links.", 42));
  const lines = {
    [MOCK_IDS.sessions[0]]: ["\x1b[1;36m● Claude\x1b[0m  KAI-094 lane A2", "", "  Edit services/kairosd/src/remote/gateway.ts (+212 -4)",
      "  Edit services/kairosd/test/remote-gateway.test.mjs (+148)", "", "\x1b[33m? Run pnpm run ci:quick ?\x1b[0m  (y/n)"],
    [MOCK_IDS.sessions[1]]: ["\x1b[1;35m▌ codex\x1b[0m  apps/remote-web", "", "  $ pnpm exec tsc -b apps/remote-web", "  \x1b[32m✓\x1b[0m built in 0.9 s", "", "> "],
    [MOCK_IDS.sessions[2]]: ["\x1b[1;36m● Claude\x1b[0m  docs sweep", "", "  \x1b[32m✓ completed\x1b[0m  3 files changed", "", "Session idle."],
  };
  const terminals = new Map(MOCK_IDS.sessions.map((id, i) => [id, {
    key: { session_id: id, runtime_epoch: 1 }, seq: 0, screen: lines[id].join("\r\n"), outputs: [], leaseGen: 1, leaseHolder: "desktop",
    state: i === 2 ? "running" : "running",
  }]));
  return { project: { project_id: MOCK_IDS.project, name: "Kairos" }, tasks, hostRecords: [], terminals };
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2" };

/** Strategy 6.4's CSP. `styleInline` adds style-src 'unsafe-inline', as the desktop's Tauri CSP has for xterm. */
export function gatewayCsp(styleInline = false) {
  return `default-src 'self'; connect-src 'self'; img-src 'self' data:;${styleInline ? " style-src 'self' 'unsafe-inline';" : ""} frame-ancestors 'none'`;
}

/**
 * Starts the mock on 127.0.0.1. `webDir` (default ../dist) serves the PWA.
 * Returns controls the tests drive: makeOffer, revoke, dropAll, setDown.
 */
export async function startMockGateway({ port = 0, webDir = fileURLToPath(new URL("../dist/", import.meta.url)), host = "127.0.0.1", publicHost, styleInline = false } = {}) {
  const CSP = gatewayCsp(styleInline);
  const world = makeWorld();
  const offers = new Map(); // code -> { access, scope, tries, expires, used }
  const devices = new Map(); // device_id -> { jwk, access, scope, label, revoked }
  const challenges = new Map(); // challenge -> { device_id, expires }
  const tickets = new Map(); // ticket -> { device_id, expires }
  const sockets = new Set();
  const events = []; // { cursor, n, body }
  const stats = { challenges: 0, tickets: 0, sockets: 0, pairs: 0, refusedSignatures: 0, connectAttempts: [] };
  /** One entry per answered hello: who connected and whether it subscribed (kairosd's ksp.connection.opened / ksp.event.subscribed). */
  const hellos = [];
  let down = false;
  let origin = "";
  let expireCursorsBefore = 0;

  const appendEvent = (type, aggregateType, aggregateId, payload) => {
    const n = events.length + 1;
    const ev = { cursor: `c${n}`, n, type, aggregate_type: aggregateType, aggregate_id: aggregateId, occurred_at: nowIso(), schema_version: 1, payload };
    events.push(ev);
    for (const s of sockets) s.pushEvent(ev);
  };

  const findTask = (taskId) => world.tasks.find((t) => t.task_id === taskId);
  const findAgent = (agentId) => world.tasks.flatMap((t) => t.agents).find((a) => a.agent_id === agentId);
  const allRecords = () => [...world.tasks.flatMap((t) => [...t.attention, ...t.agents.flatMap((a) => a.attention)]), ...world.hostRecords];

  function json(res, code, body) {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "content-security-policy": CSP, "referrer-policy": "no-referrer" });
    res.end(JSON.stringify(body));
  }
  const err = (res, code, errCode, message) => json(res, code, { error: { code: errCode, message } });

  async function readJson(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return null; }
  }

  function signingInput(deviceId, challenge) {
    // Written independently of src/signing.ts so the tests check the client against the spec, not against itself.
    return new TextEncoder().encode(["kairos-remote-v1", origin, deviceId, challenge].join("\n"));
  }

  async function api(req, res, path) {
    if (req.headers.origin !== origin) return err(res, 403, "E_FORBIDDEN", "Origin does not match this gateway");
    const body = await readJson(req);
    if (body === null) return err(res, 400, "E_INVALID_ARGUMENT", "body is not JSON");
    if (path === "/api/pair") {
      const offer = [...offers.entries()].find(([, o]) => o.state === "open" && o.expires > Date.now() && o.code === body.code);
      const open = [...offers.values()].filter((o) => o.state === "open");
      if (offer === undefined) {
        const expired = [...offers.values()].find((o) => o.code === body.code && o.expires <= Date.now());
        if (expired) return err(res, 410, "E_PAIRING_EXPIRED", "The code expired");
        for (const o of open) { o.tries += 1; if (o.tries >= 5) o.state = "burned"; }
        return err(res, 400, "E_PAIRING_INVALID", "The code is not valid");
      }
      const [, o] = offer;
      const jwk = body.public_key_jwk;
      if (jwk?.kty !== "EC" || jwk?.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string" || "d" in jwk) return err(res, 400, "E_INVALID_ARGUMENT", "public_key_jwk must be a P-256 public JWK");
      o.state = "consumed";
      const deviceId = uuid();
      devices.set(deviceId, { jwk, access: o.access, scope: o.scope, label: String(body.label ?? "Browser"), revoked: false });
      stats.pairs += 1;
      return json(res, 200, { device_id: deviceId, access: o.access, project_scope: o.scope });
    }
    const device = devices.get(body.device_id);
    if (path === "/api/challenge") {
      if (device === undefined) return err(res, 401, "E_PAIRING_INVALID", "Unknown device");
      if (device.revoked) return err(res, 401, "E_DEVICE_REVOKED", "This device was revoked");
      const challenge = b64url(randomBytes(32));
      challenges.set(challenge, { device_id: body.device_id, expires: Date.now() + 60_000 });
      stats.challenges += 1;
      return json(res, 200, { challenge, expires_at: nowIso(Date.now() + 60_000) });
    }
    if (path === "/api/ticket") {
      if (device === undefined) return err(res, 401, "E_PAIRING_INVALID", "Unknown device");
      if (device.revoked) return err(res, 401, "E_DEVICE_REVOKED", "This device was revoked");
      const issued = challenges.get(body.challenge);
      challenges.delete(body.challenge);
      if (issued === undefined || issued.device_id !== body.device_id || issued.expires < Date.now()) return err(res, 401, "E_PAIRING_INVALID", "Unknown or expired challenge");
      const key = await webcrypto.subtle.importKey("jwk", device.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      const signature = Buffer.from(String(body.signature ?? ""), "base64url");
      const ok = signature.length === 64 && await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, signingInput(body.device_id, body.challenge));
      if (!ok) { stats.refusedSignatures += 1; return err(res, 401, "E_PAIRING_INVALID", "Signature does not verify"); }
      const ticket = b64url(randomBytes(32));
      tickets.set(ticket, { device_id: body.device_id, expires: Date.now() + 30_000 });
      stats.tickets += 1;
      return json(res, 200, { ticket, expires_at: nowIso(Date.now() + 30_000) });
    }
    return err(res, 404, "E_NOT_FOUND", "no such route");
  }

  function serveStatic(res, path) {
    let rel = path === "/" || path === "/pair" || path === "/pair/" ? "/index.html" : path;
    rel = normalize(rel).replace(/^(\.\.[/\\])+/, "");
    const file = join(webDir, rel);
    if (!file.startsWith(webDir) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { "content-type": "text/plain", "content-security-policy": CSP }); res.end("not found"); return;
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "content-security-policy": CSP, "referrer-policy": "no-referrer",
      "cache-control": rel === "/sw.js" || rel === "/index.html" ? "no-cache" : "public, max-age=31536000, immutable" });
    res.end(readFileSync(file));
  }

  const server = createServer((req, res) => {
    if (down) { req.socket.destroy(); return; }
    const url = new URL(req.url ?? "/", "http://x");
    if (req.headers.host !== new URL(origin).host) { res.writeHead(421); res.end("misdirected"); return; }
    if (req.method === "POST" && url.pathname.startsWith("/api/")) { void api(req, res, url.pathname); return; }
    if (req.method === "GET" && url.pathname === "/.well-known/kairos") { json(res, 200, { service: "kairos", environment_id: "mock-environment", protocol: { major: 1, minor: 0 } }); return; }
    if (req.method === "GET") { serveStatic(res, url.pathname); return; }
    res.writeHead(405); res.end();
  });

  server.on("upgrade", (req, socket) => {
    if (down) { socket.destroy(); return; }
    const url = new URL(req.url ?? "/", "http://x");
    stats.connectAttempts.push(Date.now());
    if (url.pathname !== "/ksp" || req.headers.origin !== origin) { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    let ticket = null;
    const ws = acceptUpgrade(req, socket, (protocols) => {
      const t = protocols.find((p) => p.startsWith("kairos.ticket."));
      if (!protocols.includes("kairos.ksp.v1") || t === undefined) return null;
      ticket = t.slice("kairos.ticket.".length);
      const issued = tickets.get(ticket);
      tickets.delete(ticket); // Single use.
      if (issued === undefined || issued.expires < Date.now()) return null;
      ticket = { value: ticket, device_id: issued.device_id };
      return "kairos.ksp.v1";
    });
    if (ws === null) return;
    stats.sockets += 1;
    const session = new KspSession(ws, ticket, { world, devices, events, appendEvent, findTask, findAgent, allRecords, hellos, expired: () => expireCursorsBefore });
    sockets.add(session);
    ws.onClose = () => { sockets.delete(session); session.closed(); };
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const actual = server.address().port;
  origin = `http://${publicHost ?? `${host}:${actual}`}`;

  return {
    origin,
    stats,
    world,
    devices,
    hellos,
    /** A pairing offer; returns its code (Crockford base32, ABCD-EFGH). */
    makeOffer(access = "respond", scope = "all", ttlMs = 600_000) {
      const raw = Array.from(randomBytes(8), (b) => CROCKFORD[b % 32]).join("");
      const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
      offers.set(code, { code, access, scope, tries: 0, expires: Date.now() + ttlMs, state: "open" });
      return code;
    },
    /** Revokes a device: live sockets get connection.error E_DEVICE_REVOKED, then close 4401 (6.3). */
    revoke(deviceId) {
      const d = devices.get(deviceId);
      if (d) d.revoked = true;
      for (const s of [...sockets]) if (s.deviceId === deviceId) s.revoke();
    },
    /** Changes the grant silently (no close), as a gateway before KAI-094 round 3 did. */
    setAccess(deviceId, access) { const d = devices.get(deviceId); if (d) d.access = access; },
    /**
     * device.update on the Mac (KAI-094 lane D round 3): a changed access or project scope
     * closes that device's sockets with 4409 "grant changed", as kairosd does.
     */
    updateGrant(deviceId, { access, scope } = {}) {
      const d = devices.get(deviceId);
      if (!d) return 0;
      const changed = (access !== undefined && access !== d.access) || (scope !== undefined && JSON.stringify(scope) !== JSON.stringify(d.scope));
      if (access !== undefined) d.access = access;
      if (scope !== undefined) d.scope = scope;
      if (!changed) return 0;
      let closed = 0;
      for (const s of [...sockets]) if (s.deviceId === deviceId) { s.ws.close(4409, "grant changed"); closed += 1; }
      return closed;
    },
    /** Drops every socket without a close frame. */
    dropAll() { for (const s of [...sockets]) s.ws.drop(); },
    /** While down, every request and upgrade is cut, as with a sleeping Mac. */
    setDown(value) { down = value; },
    /** Cursors at or before `n` answer E_CURSOR_EXPIRED. */
    expireCursors() { expireCursorsBefore = events.length; },
    appendEvent,
    raiseAttention(taskIndex, kind, summary) {
      const rec = attention(uuid(), taskIndex, kind, summary, 0);
      world.tasks[taskIndex].agents[0].attention.push(rec);
      appendEvent("attention.raised", "agent", MOCK_IDS.agents[taskIndex], { task_id: MOCK_IDS.tasks[taskIndex], agent_id: MOCK_IDS.agents[taskIndex], attention_id: rec.attention_id, scope: "agent" });
      return rec;
    },
    terminalOutput(sessionIndex, text) {
      const term = world.terminals.get(MOCK_IDS.sessions[sessionIndex]);
      writeOutput(term, new TextEncoder().encode(text), sockets);
    },
    get liveSockets() { return sockets.size; },
    close: () => new Promise((resolve) => { for (const s of sockets) s.ws.drop(); server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

function writeOutput(term, bytes, sockets) {
  term.seq += 1;
  term.screen += new TextDecoder().decode(bytes);
  term.outputs.push({ seq: term.seq, bytes });
  if (term.outputs.length > 256) term.outputs.shift();
  for (const s of sockets) s.output(term, term.seq, bytes);
}

const LEVEL = { observe: 0, respond: 1, operate: 2 };
const ROWS = {
  observe: ["remote.whoami", "project.list", "task.list", "task.get", "agent.get", "attention.list", "session.list", "session.attach", "terminal.snapshot", "event.subscribe", "usage.query"],
  respond: ["attention.set", "status.feedback"],
  operate: ["lease.acquire", "terminal.input", "terminal.resize", "session.create", "session.resume", "session.terminate", "task.update"],
};
const needed = (type) => Object.entries(ROWS).find(([, rows]) => rows.includes(type))?.[0] ?? null;

/** One KSP connection behind the gateway, bound to the ticket's device. */
class KspSession {
  constructor(ws, ticket, ctx) {
    this.ws = ws;
    this.ticket = ticket.value;
    this.deviceId = ticket.device_id;
    this.ctx = ctx;
    this.decoder = new FrameDecoder();
    this.helloDone = false;
    this.subscription = null;
    this.attached = new Map(); // session_id -> view_id
    this.sockets = null;
    ws.onBinary = (bytes) => this.receive(bytes);
    ws.onText = () => ws.close(1003, "binary only");
  }

  get device() { return this.ctx.devices.get(this.deviceId); }
  send(msg) { this.ws.send(encodeControl(msg)); }
  res(id, type, body) { this.send({ v: 1, kind: "res", id, type, ok: true, body }); }
  fail(id, type, code, message) { this.send({ v: 1, kind: "res", id, type, ok: false, error: { code, message, retryable: false } }); }
  evt(type, body) { this.send({ v: 1, kind: "evt", type, body }); }

  revoke() {
    this.evt("connection.error", { code: "E_DEVICE_REVOKED", message: "This device was revoked", retryable: false });
    this.ws.close(4401, "revoked");
  }

  closed() {}

  pushEvent(ev) {
    if (this.subscription === null) return;
    this.evt("event", { subscription_id: this.subscription, ...ev, n: undefined });
  }

  output(term, seq, bytes) {
    if (!this.attached.has(term.key.session_id)) return;
    this.ws.send(encodeBinary({ binType: BIN.output, flags: 0, sessionId: term.key.session_id, runtimeEpoch: term.key.runtime_epoch, position: seq, leaseGen: 0, payload: bytes }));
  }

  receive(bytes) {
    let frames;
    try { frames = this.decoder.push(bytes); } catch { this.ws.close(1002, "frame"); return; }
    for (const frame of frames) {
      if (frame.frameType === FRAME_BINARY) { this.binary(parseBinary(frame.body)); continue; }
      const msg = parseControlBody(frame.body);
      if (msg === undefined) continue;
      if (msg.kind === "req") this.request(msg);
    }
  }

  binary(frame) {
    if (frame.binType !== BIN.input) return;
    const term = this.ctx.world.terminals.get(frame.sessionId);
    if (term === undefined) return;
    const ack = (error) => this.evt("terminal.input_ack", { ...term.key, through_input_seq: frame.position, ...(error ? { error } : {}) });
    if (LEVEL[this.device.access] < LEVEL.operate) return ack("E_ACCESS_LEVEL");
    if (term.leaseHolder !== this.deviceId || frame.leaseGen !== term.leaseGen) return ack("E_LEASE_FENCED");
    ack();
    const text = new TextDecoder().decode(frame.payload).replaceAll("\r", "\r\n");
    writeOutput(term, new TextEncoder().encode(text), [this]);
  }

  request({ id, type, body }) {
    if (!this.helloDone) {
      if (type !== "hello" || body.role !== "remote" || body.token !== this.ticket) { this.ws.close(4400, "hello"); return; }
      this.helloDone = true;
      this.ctx.hellos.push(this.hello = { client: body.client, capabilities: body.capabilities ?? [], subscribed: false });
      return this.res(id, type, { protocol: { major: 1, minor: 0 }, daemon_epoch: 7, daemon_state: "ready", capabilities: body.capabilities ?? [],
        limits: { max_control_body: 262144, max_binary_body: 262180, client_window: 2097152, max_requests_in_flight: 32, max_list_limit: 500, max_subscriptions: 64, max_input_payload: 65536 },
        host_link: "absent" });
    }
    const device = this.device;
    const level = needed(type);
    if (level === null) return this.fail(id, type, "E_ROLE_FORBIDDEN", `${type} is never remote`);
    if (LEVEL[device.access] < LEVEL[level]) return this.fail(id, type, "E_ACCESS_LEVEL", `${type} needs ${level}`);
    const { world } = this.ctx;
    switch (type) {
      case "remote.whoami": return this.res(id, type, { device_id: this.deviceId, label: device.label, access: device.access, project_scope: device.scope });
      case "project.list": return this.res(id, type, { projects: [world.project], next_cursor: null });
      case "task.list": return this.res(id, type, { tasks: world.tasks.filter((t) => body.statuses?.includes(t.status) ?? true).map(({ agents: _a, attention: _b, ...row }) => row), next_cursor: null });
      case "task.get": { const t = this.ctx.findTask(body.task_id); return t ? this.res(id, type, { task: t }) : this.fail(id, type, "E_NOT_FOUND", "no task"); }
      case "agent.get": { const a = this.ctx.findAgent(body.agent_id); return a ? this.res(id, type, { agent: a }) : this.fail(id, type, "E_NOT_FOUND", "no agent"); }
      case "attention.list": return this.res(id, type, { records: world.hostRecords.filter((r) => r.resolved_at === null), next_cursor: null });
      case "event.subscribe": {
        if (this.hello) this.hello.subscribed = true;
        const after = body.after;
        const events = this.ctx.events;
        let start = events.length;
        if (after !== null) {
          const n = Number(String(after).slice(1));
          if (!Number.isSafeInteger(n) || n < this.ctx.expired() || n > events.length) return this.fail(id, type, "E_CURSOR_EXPIRED", "cursor expired");
          start = n;
        }
        this.subscription = webcrypto.randomUUID();
        this.res(id, type, { subscription_id: this.subscription, cursor: events.length === 0 ? "c0" : `c${events.length}` });
        for (const ev of events.slice(start)) this.pushEvent(ev);
        return;
      }
      case "attention.set": {
        if (body.op !== "acknowledge") return this.fail(id, type, "E_ACCESS_LEVEL", "only acknowledge");
        const rec = this.ctx.allRecords().find((r) => r.attention_id === body.attention_id);
        if (!rec) return this.fail(id, type, "E_NOT_FOUND", "no record");
        rec.acknowledged_at ??= nowIso();
        if (!["waiting_input", "waiting_approval", "blocked"].includes(rec.kind)) { rec.resolved_at = nowIso(); rec.resolution = "acknowledged"; }
        this.res(id, type, { op: "acknowledge", attention_id: rec.attention_id, acknowledged_at: rec.acknowledged_at, resolved_at: rec.resolved_at });
        this.ctx.appendEvent("attention.acknowledged", "agent", rec.agent_id ?? rec.attention_id, { task_id: rec.task_id, agent_id: rec.agent_id, attention_id: rec.attention_id, scope: rec.scope });
        return;
      }
      case "status.feedback": return this.res(id, type, { feedback_id: webcrypto.randomUUID() });
      case "session.attach": return this.attach(id, type, body);
      case "terminal.snapshot": {
        const term = world.terminals.get(body.session_id);
        if (!term) return this.fail(id, type, "E_SESSION_UNKNOWN", "no session");
        const { meta, chunks } = snapshotOf(term);
        this.res(id, type, { snapshot: meta });
        this.sendChunks(term, chunks);
        return;
      }
      case "lease.acquire": {
        const term = world.terminals.get(body.session_id);
        if (!term) return this.fail(id, type, "E_SESSION_UNKNOWN", "no session");
        if (term.leaseHolder !== null && term.leaseHolder !== this.deviceId && body.takeover !== true) return this.fail(id, type, "E_LEASE_HELD", "Another client holds input");
        term.leaseGen += 1;
        term.leaseHolder = this.deviceId;
        return this.res(id, type, { lease_gen: term.leaseGen });
      }
      default: return this.fail(id, type, "E_UNKNOWN_TYPE", `${type} is not mocked`);
    }
  }

  attach(id, type, body) {
    const term = this.ctx.world.terminals.get(body.session_id);
    if (!term || body.runtime_epoch !== term.key.runtime_epoch) return this.fail(id, type, "E_SESSION_UNKNOWN", "no session");
    this.attached.set(term.key.session_id, body.view_id);
    const dims = { cols: 80, rows: 24 };
    const oldest = term.outputs[0]?.seq ?? term.seq + 1;
    if (body.after_seq !== null && body.after_seq >= oldest - 1 && body.after_seq <= term.seq) {
      this.res(id, type, { mode: "tail", snapshot: null, first_seq: body.after_seq + 1, dims, lease_gen: null, state: term.state });
      for (const out of term.outputs) if (out.seq > body.after_seq) this.output(term, out.seq, out.bytes);
      return;
    }
    const { meta, chunks } = snapshotOf(term);
    this.res(id, type, { mode: "snapshot", snapshot: meta, first_seq: meta.seq + 1, dims, lease_gen: null, state: term.state });
    this.sendChunks(term, chunks);
  }

  sendChunks(term, chunks) {
    chunks.forEach((bytes, index) => this.ws.send(encodeBinary({ binType: BIN.snapshot_chunk, flags: 0, sessionId: term.key.session_id, runtimeEpoch: term.key.runtime_epoch, position: index, leaseGen: 0, payload: bytes })));
  }
}

function snapshotOf(term) {
  const payload = new TextEncoder().encode(`\x1b[H\x1b[2J${term.screen}`);
  const chunkSize = 4096;
  const chunks = [];
  for (let i = 0; i < payload.length; i += chunkSize) chunks.push(payload.slice(i, i + chunkSize));
  const meta = { session_id: term.key.session_id, runtime_epoch: term.key.runtime_epoch, snapshot_id: webcrypto.randomUUID(), format: 1, seq: term.seq, cols: 80, rows: 24,
    bytes: payload.length, chunks: chunks.length, sha256: createHash("sha256").update(payload).digest("hex"), fidelity: "declared", approximations: [],
    scrollback_rows: 0, scrollback_dropped_rows: 0, active_buffer: "normal", sync_active: false, carry_bytes: 0,
    engine: { name: "mock", version: "0", adapter_version: "0" }, captured_at: nowIso() };
  return { meta, chunks };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const portArg = process.argv.indexOf("--port");
  const accessArg = process.argv.indexOf("--access");
  const gateway = await startMockGateway({ port: portArg > 0 ? Number(process.argv[portArg + 1]) : 5199, styleInline: process.argv.includes("--style-inline") });
  const code = gateway.makeOffer(accessArg > 0 ? process.argv[accessArg + 1] : "operate");
  console.log(`mock gateway: ${gateway.origin}/`);
  console.log(`pair URL:     ${gateway.origin}/pair#c=${code}`);
  setInterval(() => gateway.terminalOutput(1, `\r\n  tick ${new Date().toLocaleTimeString()}`), 15_000).unref?.();
  process.stdin.resume();
}
