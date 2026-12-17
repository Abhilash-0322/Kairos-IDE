// Strategy section 6.1: `tailscale status --json` mapped to the fields preflight needs. The CLI is
// the only source: LocalAPI port and token files under /Library/Tailscale can be stale leftovers of
// an earlier install (they are on this Mac), so reading them would talk to nothing or the wrong
// daemon.
import { RemoteError, keepOutput, redact } from "./errors.js";
import { idText, isObject, parseCliJson, str, strings } from "./json.js";
import type { TailscaleBinary } from "./locate.js";
import type { RunResult, Runner } from "./runner.js";

export type TailscaleStatus = {
  backendState: "NoState" | "NeedsLogin" | "NeedsMachineAuth" | "Stopped" | "Starting" | "Running" | string;
  online: boolean;
  dnsName: string | null;
  tailscaleIps: string[];
  magicDnsEnabled: boolean;
  certDomains: string[];
  httpsEnabled: boolean;
  tagged: boolean;
  ownerLogin: string | null;
  tailnetName: string | null;
  version: string | null;
  health: string[];
};

export const STATUS_TIMEOUT_MS = 4_000;

/** Text the CLI prints when it cannot reach tailscaled (Homebrew) or the app's extension. */
const DAEMON_DOWN = /failed to connect|doesn't appear to be running|is not running|connection refused|no such file or directory|ENOENT|dial unix|cannot connect/i;
const LOGGED_OUT = /NeedsLogin|not logged in|logged out|log in/i;

/**
 * The RemoteError for a CLI call that did not succeed. A timeout counts as a stopped daemon: the
 * CLI hangs when the app's extension is wedged, and the fix is the same (restart Tailscale).
 */
export function cliFailure(result: RunResult, what: string, fallback: RemoteError["code"]): RemoteError {
  const output = keepOutput(`${result.stderr}\n${result.stdout}`);
  if (result.timedOut) return new RemoteError("E_TAILSCALE_STOPPED", `tailscale ${what} did not answer in time`, { output });
  if (result.code === null || DAEMON_DOWN.test(result.stderr)) return new RemoteError("E_TAILSCALE_STOPPED", `tailscale ${what} could not reach the Tailscale daemon`, { output });
  if (LOGGED_OUT.test(result.stderr)) return new RemoteError("E_TAILSCALE_LOGGED_OUT", `tailscale ${what} needs a logged-in Tailscale`, { output });
  return new RemoteError(fallback, `tailscale ${what} failed with exit code ${result.code}`, { output });
}

export function parseStatus(stdout: string): TailscaleStatus {
  const root = parseCliJson(stdout);
  if (!isObject(root)) throw new RemoteError("E_TAILSCALE_STOPPED", "tailscale status --json printed no JSON", { output: keepOutput(stdout) });
  const self = isObject(root["Self"]) ? root["Self"] : {};
  const tailnet = isObject(root["CurrentTailnet"]) ? root["CurrentTailnet"] : {};
  const users = isObject(root["User"]) ? root["User"] : {};
  const capMap = isObject(self["CapMap"]) ? self["CapMap"] : {};
  const certDomains = strings(root["CertDomains"]);
  const dns = str(self["DNSName"]);
  const userId = idText(self["UserID"]);
  const owner = userId !== null ? users[userId] : undefined;
  const selfIps = strings(self["TailscaleIPs"]);
  const rootIps = strings(root["TailscaleIPs"]);
  return {
    backendState: str(root["BackendState"]) ?? "NoState",
    online: self["Online"] === true,
    dnsName: dns === null ? null : dns.replace(/\.$/, "") || null,
    tailscaleIps: rootIps.length > 0 ? rootIps : selfIps,
    magicDnsEnabled: tailnet["MagicDNSEnabled"] === true,
    certDomains,
    // CertDomains is the documented signal; the "https" node capability covers a node whose cert
    // domains are not populated yet right after the admin turns HTTPS on.
    httpsEnabled: certDomains.length > 0 || "https" in capMap || strings(self["Capabilities"]).includes("https"),
    tagged: strings(self["Tags"]).length > 0,
    ownerLogin: isObject(owner) ? str(owner["LoginName"]) : null,
    tailnetName: str(tailnet["Name"]),
    version: str(root["Version"]),
    health: strings(root["Health"]).map(redact),
  };
}

/**
 * `status --json` prints JSON in every backend state, including NeedsLogin and Stopped, so a
 * non-zero exit means the daemon is unreachable. Throws E_TAILSCALE_STOPPED then; kairosd passes a
 * null status to `preflight`, which reports `daemon_running` as failed.
 */
export async function readStatus(bin: TailscaleBinary, runner: Runner): Promise<TailscaleStatus> {
  const result = await runner(bin.path, ["status", "--json"], { timeoutMs: STATUS_TIMEOUT_MS, env: bin.env });
  if (result.timedOut || result.code !== 0) throw cliFailure(result, "status", "E_TAILSCALE_STOPPED");
  return parseStatus(result.stdout);
}
