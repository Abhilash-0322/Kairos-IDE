// One KSP connection for one CLI command: connect, `hello` as role `cli`
// (M4 section 5.2), then requests. A connect failure, a dropped connection, or
// a timeout becomes a TransportError, because the request's outcome is then
// unknown and only a retry with the same command_id can learn it.
import { KspClient, type BinaryFrame, type KspResponse } from "@kairos/ksp/ksp";
import { CLI_VERSION } from "./version.js";
import { type Endpoint, readToken } from "./endpoint.js";
import { KspRequestError, TransportError } from "./errors.js";

export type OpenOptions = {
  capabilities?: string[];
  timeoutMs?: number;
  onBinary?: (frame: BinaryFrame) => void;
  /** Agent tool shells: role `hook` with the runtime's report token instead of `ksp.token` (M4 section 5.2). */
  auth?: RuntimeAuth;
};

/** A runtime-bound credential. The token never reaches a log, the journal, or an error message. */
export type RuntimeAuth = { role: "hook"; token: string };

export type Connection = {
  client: KspClient;
  /** The role this connection authenticated as; `hook` (an agent's report token) reaches only that agent's own task. */
  role: "cli" | RuntimeAuth["role"];
  hello: Record<string, unknown>;
  /** Sends one request; resolves with its body, or throws KspRequestError or TransportError. */
  call(type: string, body: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
};

/** Wraps a raw request so every failure is a KspRequestError or a TransportError. */
async function send(client: KspClient, type: string, body: Record<string, unknown>, timeoutMs: number | undefined): Promise<KspResponse> {
  try {
    return await client.request(type, body, timeoutMs === undefined ? {} : { timeoutMs });
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ECLOSED" ? "kairosd closed the connection before answering" : (error as Error).message;
    throw new TransportError(`${type}: ${reason}`, error);
  }
}

export async function open(endpoint: Endpoint, options: OpenOptions = {}): Promise<Connection> {
  const token = options.auth?.token ?? readToken(endpoint);
  const role = options.auth?.role ?? "cli";
  let client: KspClient;
  try {
    client = await KspClient.connect(endpoint.socket, {
      timeoutMs: options.timeoutMs ?? 10_000,
      ...(options.onBinary ? { onBinary: options.onBinary } : {}),
    });
  } catch (error) {
    throw new TransportError(`cannot connect to kairosd at ${endpoint.socket} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`, error);
  }
  const hello = await send(
    client,
    "hello",
    { protocol: { major: 1, minor: 0 }, token, role, capabilities: options.capabilities ?? [], client: { name: "kairos-cli", version: CLI_VERSION } },
    undefined,
  ).catch((error: unknown) => {
    client.close();
    throw error;
  });
  if (!hello.ok) {
    // E_PROTOCOL_MAJOR leaves the connection open in `readonly` (M4 section 5.4); the CLI reports the guidance instead.
    client.close();
    throw new KspRequestError("hello", hello.error);
  }
  const call = async (type: string, body: Record<string, unknown>, timeoutMs?: number) => {
    const response = await send(client, type, body, timeoutMs);
    if (!response.ok) throw new KspRequestError(type, response.error);
    return response.body;
  };
  return { client, role, hello: hello.body, call, close: () => client.close() };
}
