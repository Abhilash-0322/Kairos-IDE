// A KSP v1 client over a Unix socket or pipe: the transport client
// (./client-core.ts) on a Node socket (./node-transport.ts), validating with
// the shipped registry by default. The CLI, kairosd tests, and conformance rigs
// build on it. Received binary payloads stay `Buffer`s here.
import type { Socket } from "node:net";
import { KspClientCore, type ClientCoreOptions } from "./client-core.js";
import { NodeSocketTransport } from "./node-transport.js";
import { kspRegistry, type KspRegistry } from "./registry.js";
import type { KspTransport } from "./transport.js";

export type { HelloOptions, KspEvent, KspResponse, ReceiveViolation } from "./client-core.js";

export type ClientOptions = Omit<ClientCoreOptions<Buffer>, "registry"> & {
  /** Defaults to the shipped KSP v1 registry, so every receive is validated. */
  registry?: KspRegistry;
};

export class KspClient extends KspClientCore<Buffer> {
  /** Starts a client on any transport, with the Node defaults. */
  constructor(transport: KspTransport, options: ClientOptions = {}) {
    super(transport, { ...options, registry: options.registry ?? kspRegistry() });
  }

  static async connect(path: string, options: ClientOptions = {}): Promise<KspClient> {
    return new KspClient(await NodeSocketTransport.connect(path), options);
  }

  /** The socket under a client from `connect`. */
  get socket(): Socket {
    if (!(this.transport instanceof NodeSocketTransport)) throw new Error("this client does not run on a Node socket");
    return this.transport.socket;
  }

  protected override copyPayload(payload: Uint8Array): Buffer {
    return Buffer.from(payload);
  }
}
