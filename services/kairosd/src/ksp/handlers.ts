// kairosd's KSP handler registry: one handler per registry type kairosd
// serves. A registered type with no handler here answers E_UNKNOWN_TYPE,
// naming the outline item that builds it (the registry row's `phase`).
import type { Socket } from "node:net";
import type { KspErr, RemoteAccessLevel, Role, TokenKind } from "@kairos/ksp/ksp";

export type RuntimeBinding = { kind: TokenKind; task_id: string; agent_id: string; session_id: string; runtime_epoch: number };
/** M12: a paired device's current grant (strategy section 6.3 `remote.whoami`). */
export type RemoteGrant = { device_id: string; label: string; access: RemoteAccessLevel; project_scope: "all" | string[] };

/** What a handler knows about the connection that sent the request. */
export type RequestContext = {
  readonly connectionId: number;
  readonly socket: Socket;
  readonly role: Role;
  readonly capabilities: ReadonlySet<string>;
  readonly binding: RuntimeBinding | null;
  readonly readonly: boolean;
  /** M12: the device grant on a gateway connection with role remote; null or absent otherwise. */
  readonly remote?: RemoteGrant | null;
  /** M21 (KAI-193): the peer Mac on a gateway connection with role peer; null or absent otherwise. */
  readonly peer?: { readonly host_id: string; readonly label: string } | null;
};

export type Handler = (request: RequestContext, body: Record<string, unknown>) => object | Promise<object>;

/** Thrown by a handler to answer with a KSP error. */
export class KspFailure extends Error {
  readonly error: KspErr;
  constructor(error: KspErr) {
    super(error.message);
    this.error = error;
  }
}

export const failWith = (error: KspErr): never => {
  throw new KspFailure(error);
};

export type HandlerEntry = { handler: Handler; serial: boolean };

export class HandlerRegistry {
  private readonly entries = new Map<string, HandlerEntry>();

  /**
   * `serial` handlers run one at a time per connection, in arrival order
   * (M4 section 4.2: requests naming one session Key keep their order).
   * Others answer as soon as they finish.
   */
  register(type: string, handler: Handler, { serial = false }: { serial?: boolean } = {}): this {
    if (this.entries.has(type)) throw new Error(`a handler for ${type} is already registered`);
    this.entries.set(type, { handler, serial });
    return this;
  }

  /**
   * M21 section 8 (KAI-193 L5): replaces a registered handler with one built around it, keeping its
   * serial flag. Used to add other Macs' mirrored rows to a list, or to send a request about another
   * Mac's record to its owner, without each handler knowing about sync.
   */
  wrap(type: string, around: (inner: Handler) => Handler): this {
    const entry = this.entries.get(type);
    if (entry === undefined) throw new Error(`no handler for ${type} to wrap`);
    this.entries.set(type, { handler: around(entry.handler), serial: entry.serial });
    return this;
  }

  get(type: string): HandlerEntry | undefined {
    return this.entries.get(type);
  }

  types(): string[] {
    return [...this.entries.keys()];
  }
}
