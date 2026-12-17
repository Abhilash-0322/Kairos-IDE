// Strategy section 6.1: who is behind a tailnet address. The gateway records the node at pairing
// time (devices.tailscale_node). A tagged node has no person behind it, so its login is null and
// can never match the owner-only filter.
import { isObject, parseCliJson, str, strings } from "./json.js";
import type { TailscaleBinary } from "./locate.js";
import type { Runner } from "./runner.js";
import { cliFailure } from "./status.js";

export const WHOIS_TIMEOUT_MS = 4_000;

/** `100.x.y.z`, `fd7a:…`, either with a port, or `[v6]:port`; never something the CLI reads as a flag. */
const ADDRESS = /^(?:\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?|\[[0-9a-fA-F:]+\](?::\d{1,5})?|[0-9a-fA-F:]*:[0-9a-fA-F:]+)$/;

export type WhoisResult = { login: string | null; nodeStableId: string | null; tagged: boolean };

export function parseWhois(stdout: string): WhoisResult | null {
  const root = parseCliJson(stdout);
  if (!isObject(root)) return null;
  const node = isObject(root["Node"]) ? root["Node"] : {};
  const profile = isObject(root["UserProfile"]) ? root["UserProfile"] : {};
  const tagged = strings(node["Tags"]).length > 0;
  return { login: tagged ? null : str(profile["LoginName"]), nodeStableId: str(node["StableID"]), tagged };
}

/** Null for an unknown peer (`peer not found`) or an address that is not an IP; throws when the daemon is unreachable. */
export async function whois(bin: TailscaleBinary, runner: Runner, addr: string): Promise<WhoisResult | null> {
  if (!ADDRESS.test(addr)) return null;
  const result = await runner(bin.path, ["whois", "--json", addr], { timeoutMs: WHOIS_TIMEOUT_MS, env: bin.env });
  if (!result.timedOut && result.code !== 0 && /peer not found|no match/i.test(`${result.stderr}\n${result.stdout}`)) return null;
  if (result.timedOut || result.code !== 0) throw cliFailure(result, "whois", "E_TAILSCALE_STOPPED");
  return parseWhois(result.stdout);
}
