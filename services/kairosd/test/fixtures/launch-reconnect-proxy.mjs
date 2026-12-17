// TEST ONLY. A transparent M2 link to the reviewed native host. Hold the first terminate
// before any host effect, then disconnect only that link when the fixture explicitly releases it.
// Persist only fixed identity/counter fields. Never persist a frame, argv, env or token.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { FRAME_CONTROL, FrameDecoder, parseControlBody } from "@kairos/ksp/pty";

export async function runProxy({ native, control, statsFile }) {
  const args = process.argv.slice(2);
  const endpointAt = args.indexOf("--endpoint") + 1;
  const endpoint = args[endpointAt];
  if (!endpoint || endpointAt === 0) throw new Error("fixture endpoint required");
  const backendEndpoint = `${endpoint}.native`;
  const nativeArgs = [...args];
  nativeArgs[endpointAt] = backendEndpoint;
  const child = spawn(native, nativeArgs, { stdio: "ignore" });
  const stats = { proxy_pid: process.pid, native_pid: child.pid, endpoint, backend_endpoint: backendEndpoint, connections: 0, spawns: [], forwarded_terminates: 0, held_terminate: null, disconnects: 0, provider_pids: [] };
  const save = () => { writeFileSync(`${statsFile}.tmp`, JSON.stringify(stats), { mode: 0o600 }); renameSync(`${statsFile}.tmp`, statsFile); };
  save();
  child.on("error", () => process.exit(1));
  child.on("exit", () => { if (!stopping) process.exit(1); });
  let stopping = false;
  let injected = false;
  let held = null;
  const sockets = new Set();
  const server = createServer((front) => {
    stats.connections += 1;
    save();
    const back = createConnection(backendEndpoint);
    sockets.add(front); sockets.add(back);
    for (const [socket, peer] of [[front, back], [back, front]]) {
      socket.on("error", () => socket.destroy());
      socket.on("close", () => { sockets.delete(socket); peer.destroy(); });
    }
    const requests = new Map();
    const incoming = new FrameDecoder();
    const outgoing = new FrameDecoder();
    front.on("data", (chunk) => {
      try {
        for (const frame of incoming.push(chunk)) {
          const message = frame.frameType === FRAME_CONTROL ? parseControlBody(frame.body) : null;
          if (message?.kind === "req" && message.type === "pty.spawn") {
            const body = message.body;
            const candidate = body.argv?.[1] === "resume" ? body.argv[2] : null;
            const item = { session_id: body.session_id, runtime_epoch: body.runtime_epoch, cwd: body.cwd,
              resumed_conversation: typeof candidate === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(candidate) ? candidate : null, pid: null, state: "spawning" };
            stats.spawns.push(item);
            requests.set(message.id, item);
            save();
          }
          if (message?.kind === "req" && message.type === "pty.terminate") {
            if (!injected) {
              injected = true;
              stats.held_terminate = { session_id: message.body.session_id, runtime_epoch: message.body.runtime_epoch };
              held = { front, back };
              save();
              continue;
            }
            stats.forwarded_terminates += 1;
            save();
          }
          const packet = Buffer.alloc(8 + frame.body.length);
          packet.writeUInt32BE(frame.body.length, 0);
          packet[4] = frame.frameType;
          frame.body.copy(packet, 8);
          back.write(packet);
        }
      } catch { front.destroy(); back.destroy(); }
    });
    back.on("data", (chunk) => {
      // Forward native bytes unchanged; decoding below is only for safe cleanup counters.
      front.write(chunk);
      try {
        for (const frame of outgoing.push(chunk)) {
          if (frame.frameType !== FRAME_CONTROL) continue;
          const message = parseControlBody(frame.body);
          const body = message?.body;
          const item = message?.kind === "res" ? requests.get(message.id)
            : stats.spawns.find((row) => row.session_id === body?.session_id && row.runtime_epoch === body?.runtime_epoch);
          if (item && body) {
            if (typeof body.state === "string") item.state = body.state;
            if (Number.isInteger(body.pid) && body.pid > 1) {
              item.pid = body.pid;
              if (!stats.provider_pids.includes(body.pid)) stats.provider_pids.push(body.pid);
            }
            save();
          }
        }
      } catch { front.destroy(); back.destroy(); }
    });
  });
  const release = setInterval(() => {
    if (!held) return;
    try {
      if (JSON.parse(readFileSync(control, "utf8")).release !== "disconnect") return;
      stats.disconnects += 1;
      save();
      held.front.destroy(); held.back.destroy(); held = null;
    } catch { /* The owner may be replacing the tiny control file. */ }
  }, 20);
  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(release);
    server.close();
    for (const socket of sockets) socket.destroy();
    child.once("exit", () => process.exit(0));
    child.kill("SIGTERM");
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  while (!existsSync(backendEndpoint)) {
    if (child.exitCode !== null) throw new Error("native host exited before endpoint creation");
    await sleep(20);
  }
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(endpoint, resolve); });
}
