// One model worker (M3 section 2, KAI-007 R6). It owns the models of the
// sessions pinned to it and serves them round-robin, at most 64 KiB per turn,
// so parsing never runs on a control loop and one busy session cannot starve
// another. Each session is one ordered stream.
import { parentPort, workerData } from "node:worker_threads";
import { createHeadlessAdapter, type HeadlessAdapterOptions } from "./headless-adapter.js";
import type { ModelSpec, StreamEvent, TerminalModel } from "./types.js";

export const TURN_BYTES = 65_536;

type Request =
  | { op: "open"; id: number; spec: ModelSpec }
  | { op: "apply"; id: number; reqId: number; event: StreamEvent }
  | { op: "snapshot"; id: number; reqId: number; opts: { maxBytes: number; waitMs: number } }
  | { op: "status"; id: number; reqId: number }
  | { op: "close"; id: number }
  | { op: "selfTest"; reqId: number };

type Session = { model: TerminalModel; queue: { reqId: number; event: StreamEvent }[] };

const port =
  parentPort ??
  (() => {
    throw new Error("worker-entry runs only as a worker thread");
  })();
const adapter = createHeadlessAdapter((workerData ?? {}) as HeadlessAdapterOptions);
const sessions = new Map<number, Session>();
const ready: number[] = [];
let running = false;

const fail = (reqId: number, error: unknown): void => {
  const code = (error as { code?: string }).code ?? "E_ENGINE";
  port.postMessage({ reqId, ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
};

async function serve(): Promise<void> {
  if (running) return;
  running = true;
  while (ready.length > 0) {
    const id = ready.shift() as number;
    const session = sessions.get(id);
    if (!session) continue;
    let budget = TURN_BYTES;
    while (session.queue.length > 0 && budget > 0) {
      const { reqId, event } = session.queue.shift() as { reqId: number; event: StreamEvent };
      try {
        await session.model.apply(event);
        port.postMessage({ reqId, ok: true, value: session.model.status() });
      } catch (error) {
        fail(reqId, error);
      }
      budget -= event.kind === "output" ? event.bytes.length : 1;
    }
    if (session.queue.length > 0) ready.push(id);
    // Yield between turns so snapshot and status requests interleave.
    await new Promise((resolve) => setImmediate(resolve));
  }
  running = false;
}

port.on("message", (message: Request) => {
  switch (message.op) {
    case "selfTest":
      port.postMessage({ reqId: message.reqId, ok: true, value: adapter.selfTest() });
      return;
    case "open": {
      const model = adapter.open(message.spec);
      model.onReply((bytes, afterSeq) => port.postMessage({ op: "reply", id: message.id, bytes, afterSeq }));
      sessions.set(message.id, { model, queue: [] });
      return;
    }
    case "apply": {
      const session = sessions.get(message.id);
      if (!session) return fail(message.reqId, Object.assign(new Error("E_CLOSED: model is closed"), { code: "E_CLOSED" }));
      session.queue.push({ reqId: message.reqId, event: message.event });
      if (!ready.includes(message.id)) ready.push(message.id);
      void serve();
      return;
    }
    case "snapshot": {
      const session = sessions.get(message.id);
      if (!session) return fail(message.reqId, Object.assign(new Error("E_CLOSED: model is closed"), { code: "E_CLOSED" }));
      session.model.snapshot(message.opts).then(
        (value) => port.postMessage({ reqId: message.reqId, ok: true, value }),
        (error: unknown) => fail(message.reqId, error),
      );
      return;
    }
    case "status": {
      const session = sessions.get(message.id);
      if (!session) return fail(message.reqId, Object.assign(new Error("E_CLOSED: model is closed"), { code: "E_CLOSED" }));
      port.postMessage({ reqId: message.reqId, ok: true, value: session.model.status() });
      return;
    }
    case "close": {
      sessions.get(message.id)?.model.close();
      sessions.delete(message.id);
      return;
    }
  }
});
