// A Node stand-in for the Rust relay's ksp_open (M13 section 9.3): a
// KspClient on a Unix socket that sends hello itself, exposed through the
// renderer's OpenConnection seam. Tests use it against fake KSP servers.
import { ksp } from "@kairos/ksp";

export function nodeOpener(path, token = "tok") {
  return async (kind, handlers) => {
    const client = await ksp.KspClient.connect(path, {
      timeoutMs: 10_000,
      onEvent: handlers.onEvent,
      onBinary: (frame) => handlers.onBinary?.({
        kind: frame.binType === ksp.BIN.output ? "output" : "snapshot_chunk",
        session_id: frame.sessionId,
        runtime_epoch: frame.runtimeEpoch,
        position: frame.position,
        bytes: frame.payload.buffer.slice(frame.payload.byteOffset, frame.payload.byteOffset + frame.payload.byteLength),
      }),
    });
    const hello = await client.hello({ token, role: "desktop", capabilities: [kind === "control" ? "event.push" : "terminal.stream"], client: { name: "kairos-desktop", version: "0.0.0" } });
    if (!hello.ok) {
      client.close();
      throw Object.assign(new Error(hello.error.message), { code: hello.error.code });
    }
    const conn = {
      request: (type, body, options) => client.request(type, body, options),
      event: (type, body) => client.event(type, body),
      input: (key, seq, leaseGen, payload) => client.input(key, seq, leaseGen, Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)),
      close: () => client.close(),
      closed: client.closed,
    };
    return { conn, hello: hello.body };
  };
}
