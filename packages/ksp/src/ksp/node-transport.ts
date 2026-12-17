// A KSP transport over a Node socket or pipe: the CLI, kairosd tests, and
// conformance rigs. Node only; the browser entry never imports this file.
import { createConnection, type Socket } from "node:net";
import type { KspTransport, TransportSink } from "./transport.js";

export class NodeSocketTransport implements KspTransport {
  readonly socket: Socket;

  constructor(socket: Socket) {
    this.socket = socket;
  }

  /** Connects to a Unix socket or named pipe path. */
  static connect(path: string): Promise<NodeSocketTransport> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.off("error", reject);
        resolve(new NodeSocketTransport(socket));
      });
    });
  }

  start(sink: TransportSink): void {
    this.socket.once("close", () => sink.close());
    this.socket.on("error", () => this.socket.destroy());
    this.socket.on("data", (chunk: Buffer) => sink.data(chunk));
  }

  write(bytes: Uint8Array): void {
    if (!this.socket.destroyed) this.socket.write(bytes);
  }

  close(): void {
    this.socket.destroy();
  }

  get closed(): boolean {
    return this.socket.destroyed;
  }
}
