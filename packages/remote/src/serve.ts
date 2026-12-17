// Strategy sections 2.2 and 6.1: Kairos publishes its loopback gateway with a supervised
// foreground `tailscale serve`. tailscaled deletes a foreground session's config when the process
// exits, so a crashed kairosd leaves no route behind, and a foreground session refuses a port that
// any other config already uses. Serve config is shared by every app on this login profile, so
// this module never runs `serve reset` and only ever removes its own route, by stopping its child.
import { RemoteError, keepOutput } from "./errors.js";
import { isObject, parseCliJson, str, type Json } from "./json.js";
import type { TailscaleBinary } from "./locate.js";
import { spawnRunner, type Runner, type Spawn } from "./runner.js";
import { cliFailure } from "./status.js";

export type ServeRoute = { httpsPort: number; target: string; foreground: boolean; funnel: boolean };

export interface ServeSession {
  readonly httpsPort: number;
  readonly target: string;
  stop(): Promise<void>;
  onExit(cb: (reason: string) => void): void;
}

export const SERVE_STATUS_TIMEOUT_MS = 4_000;
export const READY_TIMEOUT_MS = 10_000;
const READY_POLL_MS = 250;
const STOP_EXIT_TIMEOUT_MS = 5_000;
const STOP_ROUTE_TIMEOUT_MS = 5_000;

/** Trailing slashes are cosmetic: `http://127.0.0.1:5000/` and `http://127.0.0.1:5000` are one target. */
export const normalizeTarget = (target: string): string => target.replace(/\/+$/, "");

/** What one handler serves, in the CLI's own target syntax. */
function handlerTarget(handler: Record<string, Json>): string {
  const proxy = str(handler["Proxy"]);
  if (proxy !== null) return proxy;
  const path = str(handler["Path"]);
  if (path !== null) return path;
  const text = handler["Text"];
  if (typeof text === "string") return `text:${text}`;
  return "";
}

const portOf = (hostPort: string): number => Number(hostPort.slice(hostPort.lastIndexOf(":") + 1));

/** Routes of one `ipn.ServeConfig` (the top level, or one `Foreground` session). */
function routesOf(config: Record<string, Json>, foreground: boolean): ServeRoute[] {
  const tcp = isObject(config["TCP"]) ? config["TCP"] : {};
  const web = isObject(config["Web"]) ? config["Web"] : {};
  const allowFunnel = isObject(config["AllowFunnel"]) ? config["AllowFunnel"] : {};
  const funnelPorts = new Set(Object.entries(allowFunnel).filter(([, on]) => on === true).map(([hostPort]) => portOf(hostPort)));
  const routes: ServeRoute[] = [];
  const seen = new Set<number>();
  for (const [hostPort, site] of Object.entries(web)) {
    const port = portOf(hostPort);
    if (!Number.isInteger(port) || !isObject(site)) continue;
    seen.add(port);
    const handlers = isObject(site["Handlers"]) ? site["Handlers"] : {};
    const entries = Object.values(handlers).filter(isObject);
    // A web site without handlers still holds its port.
    for (const handler of entries.length > 0 ? entries : [{}]) {
      routes.push({ httpsPort: port, target: handlerTarget(handler), foreground, funnel: funnelPorts.has(port) });
    }
  }
  // TCP entries hold a port even without a web site: raw TCP forwards (`serve --tcp`) and
  // TLS-terminated TCP. They conflict with a new HTTPS listener on the same port.
  for (const [portText, entry] of Object.entries(tcp)) {
    const port = Number(portText);
    if (!Number.isInteger(port) || seen.has(port)) continue;
    const forward = isObject(entry) ? str(entry["TCPForward"]) : null;
    routes.push({ httpsPort: port, target: forward === null ? "" : `tcp://${forward}`, foreground, funnel: funnelPorts.has(port) });
  }
  return routes;
}

/** Parses `serve status --json` (an `ipn.ServeConfig`; `{}` when nothing is served). */
export function parseServe(stdout: string): ServeRoute[] {
  const trimmed = stdout.trim();
  if (trimmed === "") return [];
  const root = parseCliJson(trimmed);
  if (!isObject(root)) throw new RemoteError("E_SERVE_FAILED", "tailscale serve status --json printed no JSON", { output: keepOutput(stdout) });
  const routes = routesOf(root, false);
  const sessions = isObject(root["Foreground"]) ? root["Foreground"] : {};
  for (const session of Object.values(sessions)) {
    if (isObject(session)) routes.push(...routesOf(session, true));
  }
  return routes.sort((a, b) => a.httpsPort - b.httpsPort || Number(a.foreground) - Number(b.foreground) || a.target.localeCompare(b.target));
}

export async function readServe(bin: TailscaleBinary, runner: Runner): Promise<ServeRoute[]> {
  const result = await runner(bin.path, ["serve", "status", "--json"], { timeoutMs: SERVE_STATUS_TIMEOUT_MS, env: bin.env });
  if (result.timedOut || result.code !== 0) throw cliFailure(result, "serve status", "E_SERVE_FAILED");
  return parseServe(result.stdout);
}

const isOurs = (route: ServeRoute, httpsPort: number, target: string): boolean =>
  route.foreground && route.httpsPort === httpsPort && normalizeTarget(route.target) === normalizeTarget(target);

/** CLI text for a port another config already holds (source `validateServeConfigUpdate`). */
const PORT_IN_USE = /listener already exists|already serving|already in use|port \d+ is (?:already )?(?:in use|taken)/i;
/**
 * CLI text when HTTPS certificates or Serve are off for the tailnet. The CLI then prints an enable
 * URL and waits, or exits 0 without serving, so this text and a missing route are the only signals.
 */
const HTTPS_OFF = /not enabled on your tailnet|https (?:is |are )?(?:not enabled|disabled)|enable https|https certificates|\/f\/(?:serve|https)\b/i;

function classifyOutput(output: string): RemoteError | null {
  if (PORT_IN_USE.test(output)) return new RemoteError("E_PORT_IN_USE", "another Tailscale Serve configuration already uses this port", { output: keepOutput(output) });
  if (HTTPS_OFF.test(output)) return new RemoteError("E_HTTPS_OFF", "HTTPS certificates are off for this tailnet", { output: keepOutput(output) });
  return null;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Starts a foreground `tailscale serve --https=<port> <target>` child and resolves once
 * `serve status --json` lists that foreground route. Before spawning, a port already held by any
 * config fails fast with E_PORT_IN_USE. During startup, port-conflict or HTTPS-off output, an
 * early exit, a Funnel on the port, or no route within `readyTimeoutMs` kill the child and reject.
 */
export async function startServe(
  bin: TailscaleBinary,
  opts: { httpsPort: number; target: string; spawn: Spawn; readyTimeoutMs?: number },
): Promise<ServeSession> {
  const { httpsPort, target } = opts;
  if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) throw new RemoteError("E_SERVE_FAILED", `invalid HTTPS port ${httpsPort}`);
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/\S*)?$/.test(target)) {
    // The gateway is loopback-only (strategy section 1, lesson 1); anything else is a caller bug.
    throw new RemoteError("E_SERVE_FAILED", "serve target must be a loopback http(s) URL");
  }
  const runner = spawnRunner(opts.spawn);
  const before = await readServe(bin, runner);
  if (before.some((route) => route.httpsPort === httpsPort)) {
    throw new RemoteError("E_PORT_IN_USE", `Tailscale Serve already uses port ${httpsPort}`, { port: httpsPort });
  }

  let child: ReturnType<Spawn>;
  try {
    child = opts.spawn(bin.path, ["serve", `--https=${httpsPort}`, target], { env: { ...process.env, ...bin.env }, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new RemoteError("E_TAILSCALE_MISSING", "could not start the Tailscale CLI", { output: keepOutput(String(error)) });
  }

  // Mutable child state lives in one object: the event handlers below write it, and TypeScript's
  // narrowing would otherwise treat plain `let` flags as never changing inside the ready loop.
  const proc: {
    output: string;
    exited: { code: number | null; signal: NodeJS.Signals | null } | null;
    spawnError: Error | null;
    stopping: boolean;
    ready: boolean;
    exitReason: string | null;
  } = { output: "", exited: null, spawnError: null, stopping: false, ready: false, exitReason: null };
  const exitWaiters: Array<() => void> = [];
  const exitListeners: Array<(reason: string) => void> = [];
  const keep = (chunk: string) => {
    proc.output = (proc.output + chunk).slice(-16_384);
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  child.on("error", (error) => {
    proc.spawnError = error;
  });
  child.on("close", (code, signal) => {
    proc.exited = { code, signal };
    for (const waiter of exitWaiters.splice(0)) waiter();
    if (proc.stopping || !proc.ready) return;
    const reason = `tailscale serve exited (${signal ?? `code ${code}`}): ${keepOutput(proc.output) || "no output"}`;
    proc.exitReason = reason;
    for (const listener of exitListeners) listener(reason);
  });

  const waitExit = (ms: number) =>
    new Promise<boolean>((resolve) => {
      if (proc.exited !== null) return resolve(true);
      const timer = setTimeout(() => resolve(false), ms);
      exitWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  const kill = async () => {
    proc.stopping = true;
    if (proc.exited !== null) return;
    child.kill("SIGTERM");
    if (!(await waitExit(STOP_EXIT_TIMEOUT_MS))) {
      child.kill("SIGKILL");
      await waitExit(STOP_EXIT_TIMEOUT_MS);
    }
  };
  const fail = async (error: RemoteError): Promise<never> => {
    await kill();
    throw error;
  };

  const deadline = Date.now() + (opts.readyTimeoutMs ?? READY_TIMEOUT_MS);
  for (;;) {
    if (proc.spawnError !== null) return fail(new RemoteError("E_TAILSCALE_MISSING", "could not start the Tailscale CLI", { output: keepOutput(String(proc.spawnError)) }));
    const early = classifyOutput(proc.output);
    if (early !== null) return fail(early);
    if (proc.exited !== null) {
      const { code, signal } = proc.exited;
      // Exit 0 without a route is how `serve` reacts to HTTPS being off on some versions.
      if (code === 0) return fail(new RemoteError("E_HTTPS_OFF", "tailscale serve exited without serving; HTTPS certificates are likely off", { output: keepOutput(proc.output) }));
      return fail(new RemoteError("E_SERVE_FAILED", `tailscale serve exited (${signal ?? `code ${code}`})`, { output: keepOutput(proc.output) }));
    }
    let routes: ServeRoute[] = [];
    try {
      routes = await readServe(bin, runner);
    } catch {
      // A transient status failure is retried until the deadline.
    }
    const ours = routes.find((route) => isOurs(route, httpsPort, target));
    if (ours !== undefined) {
      if (ours.funnel) return fail(new RemoteError("E_FUNNEL_ON", `Funnel is on for port ${httpsPort}`, { port: httpsPort }));
      break;
    }
    if (Date.now() >= deadline) return fail(new RemoteError("E_SERVE_TIMEOUT", `tailscale serve did not publish port ${httpsPort} in time`, { output: keepOutput(proc.output) }));
    await delay(READY_POLL_MS);
  }
  proc.ready = true;

  return {
    httpsPort,
    target,
    async stop() {
      await kill();
      // tailscaled drops a foreground session when its watcher disconnects; confirm it did.
      const until = Date.now() + STOP_ROUTE_TIMEOUT_MS;
      for (;;) {
        let routes: ServeRoute[] | null = null;
        try {
          routes = await readServe(bin, runner);
        } catch {
          routes = null;
        }
        if (routes !== null && !routes.some((route) => isOurs(route, httpsPort, target))) return;
        if (Date.now() >= until) throw new RemoteError("E_SERVE_FAILED", `the foreground route on port ${httpsPort} is still listed after stop`, { port: httpsPort });
        await delay(READY_POLL_MS);
      }
    },
    onExit(cb) {
      exitListeners.push(cb);
      if (proc.exitReason !== null) {
        const reason = proc.exitReason;
        queueMicrotask(() => cb(reason));
      }
    },
  };
}
