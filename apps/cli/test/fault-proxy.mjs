// A Unix-socket proxy between the CLI and kairosd that injects one fault per
// client connection. It counts frames with @kairos/ksp's decoder: the first
// client frame is `hello` and the second is the command; the first daemon
// frame is the hello response and the second is the command's response (the
// CLI asks for no capabilities, so no event can come between them).
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";

/**
 * Modes, consumed one per accepted connection (then "pass"):
 * - "pass": forward everything.
 * - "dropAfterSend": forward the command, then close both sides at once; the answer is lost.
 * - "dropResponse": forward the command, and close both sides when the answer arrives instead of forwarding it.
 * - { kill: fn }: forward the command, then call fn (which kills kairosd) and close.
 */
export async function faultProxy(t, upstreamPath, dir) {
  const path = join(dir, "proxy.sock");
  const modes = [];
  const counts = { connections: 0, faults: 0 };
  const sockets = new Set();
  const server = createServer((client) => {
    counts.connections += 1;
    const mode = modes.shift() ?? "pass";
    const upstream = createConnection(upstreamPath);
    sockets.add(client);
    sockets.add(upstream);
    const both = () => {
      client.destroy();
      upstream.destroy();
    };
    upstream.on("error", both);
    client.on("error", both);
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.end());
    const fromClient = new ksp.FrameDecoder();
    const fromDaemon = new ksp.FrameDecoder();
    let clientFrames = 0;
    let daemonFrames = 0;
    client.on("data", (chunk) => {
      clientFrames += fromClient.push(chunk).length;
      if (clientFrames >= 2 && mode === "dropAfterSend") {
        counts.faults += 1;
        upstream.end(chunk); // kairosd reads the command, then end of stream; a close never cancels a command (M4 section 5.1).
        client.destroy();
        return;
      }
      if (clientFrames >= 2 && typeof mode === "object") {
        counts.faults += 1;
        upstream.write(chunk, () => {
          mode.kill();
          both();
        });
        return;
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      const frames = fromDaemon.push(chunk).length;
      if (mode === "dropResponse" && daemonFrames + frames >= 2) {
        counts.faults += 1;
        both();
        return;
      }
      daemonFrames += frames;
      client.write(chunk);
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  t.after(() => {
    for (const s of sockets) s.destroy();
    return new Promise((resolve) => server.close(() => resolve()));
  });
  return { path, modes, counts };
}
