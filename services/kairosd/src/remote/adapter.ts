// The Tailscale adapter seam (KAI-094 strategy section 6.1, lane A1's `packages/remote`). kairosd
// uses it only through this interface, so tests run a fake and the real package loads lazily. The
// types restate the frozen contract; when packages/remote lands, `loadTailscaleAdapter` binds it.
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";

export type TailscaleBinary = { path: string; variant: "homebrew" | "app" | "standalone-cli" | "path" | "override"; env: Record<string, string> };
export type TailscaleStatus = {
  backendState: string; online: boolean; dnsName: string | null; tailscaleIps: string[]; magicDnsEnabled: boolean; certDomains: string[];
  httpsEnabled: boolean; tagged: boolean; ownerLogin: string | null; tailnetName: string | null; version: string | null; health: string[];
};
export type ServeRoute = { httpsPort: number; target: string; foreground: boolean; funnel: boolean };
export interface ServeSession { readonly httpsPort: number; readonly target: string; stop(): Promise<void>; onExit(cb: (reason: string) => void): void }
export type CheckId = "tailscale_installed" | "daemon_running" | "logged_in" | "node_online" | "magicdns" | "https_certs"
  | "not_tagged" | "port_available" | "funnel_off" | "gateway_listening" | "route_published" | "route_reachable";
export type Fix = { kind: "open_url" | "copy_command" | "open_app" | "action"; label: string; value: string };
export type Check = { id: CheckId; state: "ok" | "fail" | "pending" | "skipped"; summary: string; fix: Fix | null };

export const PREFLIGHT_IDS: readonly CheckId[] = ["tailscale_installed", "daemon_running", "logged_in", "node_online", "magicdns", "https_certs", "not_tagged", "port_available", "funnel_off"];
export const LIVE_IDS: readonly CheckId[] = ["gateway_listening", "route_published", "route_reachable"];

/** Strategy section 6.1 with the runner and spawn already bound. */
export interface TailscaleAdapter {
  locate(): Promise<TailscaleBinary | null>;
  readStatus(bin: TailscaleBinary): Promise<TailscaleStatus>;
  readServe(bin: TailscaleBinary): Promise<ServeRoute[]>;
  startServe(bin: TailscaleBinary, opts: { httpsPort: number; target: string }): Promise<ServeSession>;
  preflight(input: { bin: TailscaleBinary | null; status: TailscaleStatus | null; serve: ServeRoute[]; httpsPort: number; ownTarget: string | null }): Check[];
  redact(text: string): string;
}

type RemotePackage = {
  locateTailscale(opts: { runner: unknown; env: NodeJS.ProcessEnv; exists(path: string): boolean }): Promise<TailscaleBinary | null>;
  readStatus(bin: TailscaleBinary, runner: unknown): Promise<TailscaleStatus>;
  readServe(bin: TailscaleBinary, runner: unknown): Promise<ServeRoute[]>;
  startServe(bin: TailscaleBinary, opts: { httpsPort: number; target: string; spawn: typeof spawn }): Promise<ServeSession>;
  preflight: TailscaleAdapter["preflight"];
  redact(text: string): string;
};

/** Section 6.1's Runner over execFile, never a shell. */
function runner(file: string, args: string[], opts: { timeoutMs: number; env?: Record<string, string> }) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    execFile(file, args, { timeout: opts.timeoutMs, env: { ...process.env, ...opts.env }, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      const e = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      resolve({ code: e === null ? 0 : typeof e.code === "number" ? e.code : null, stdout, stderr, timedOut: e?.killed === true });
    });
  });
}

/** Binds lane A1's package when it is installed; null otherwise (remote access then reports tailscale_installed failing). */
export async function loadTailscaleAdapter(env: NodeJS.ProcessEnv = process.env): Promise<TailscaleAdapter | null> {
  const name = "@kairos/remote";
  let pkg: RemotePackage;
  try {
    pkg = (await import(name)) as RemotePackage;
  } catch {
    return null;
  }
  return {
    locate: () => pkg.locateTailscale({ runner, env, exists: existsSync }),
    readStatus: (bin) => pkg.readStatus(bin, runner),
    readServe: (bin) => pkg.readServe(bin, runner),
    startServe: (bin, opts) => pkg.startServe(bin, { ...opts, spawn }),
    preflight: (input) => pkg.preflight(input),
    redact: (text) => pkg.redact(text),
  };
}
