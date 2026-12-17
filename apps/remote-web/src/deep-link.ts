// The native app's pairing link (KAI-094 lane D). The Mac's QR code encodes
// `kairos://pair?gateway=<gateway origin>#c=<CODE>`, which iOS hands to the
// Kairos app (custom scheme `kairos`). The PWA keeps its own https link,
// `https://<mac>.ts.net:8443/pair#c=<CODE>`; both carry the same one-time
// code in the fragment, so the code never sits in a query string that a
// log or a share sheet keeps.
//
// The app is not served by the gateway, so the link has to name it. Only an
// https origin under `.ts.net` is accepted: Serve publishes nothing else
// (strategy 6.1 MagicDNS and HTTPS checks), and a QR code from anywhere else
// cannot point the app's pairing request, and its new key, at another host.
import { normalizeCode } from "./pairing.js";

export const APP_SCHEME = "kairos";

/**
 * The gateway origin `text` names, as `https://host[:port]`, or null when it
 * is not an https origin under `.ts.net` (a path, query, fragment, or user
 * name also refuses it: an origin is all the app may store).
 */
export function gatewayOrigin(text: string): string | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(".ts.net") || host.split(".").some((label) => label === "")) return null;
  return url.origin;
}

/** `kairos://pair?gateway=<origin>#c=<CODE>`; null when either part is not valid. */
export function appPairLink(gateway: string, code: string): string | null {
  const origin = gatewayOrigin(gateway);
  const normalized = normalizeCode(code);
  if (origin === null || normalized === null) return null;
  // ":" and "/" are legal in a query (RFC 3986 section 3.4), so the origin
  // goes in unescaped and the QR code stays small.
  return `${APP_SCHEME}://pair?gateway=${origin}#c=${normalized}`;
}

/** The app link for a gateway pair URL (`https://<host>:<port>/pair#c=<CODE>`, kairosd's `pair_url`). */
export function appLinkForPairUrl(pairUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(pairUrl);
  } catch {
    return null;
  }
  const code = new URLSearchParams(url.hash.slice(1)).get("c");
  if (code === null || url.pathname !== "/pair") return null;
  return appPairLink(url.origin, code);
}

export type PairLink = { gateway: string; code: string | null };

/**
 * Reads a `kairos://pair` link. Returns null for any other link. A link with
 * a good gateway and a missing or malformed code still opens the pair screen,
 * with an empty code field, so a person can type the code from the Mac.
 */
export function parsePairLink(link: string): PairLink | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:`) return null;
  // `kairos://pair?...` parses with host "pair"; `kairos:pair?...` with path "pair".
  const target = url.host !== "" ? `${url.host}${url.pathname.replace(/\/$/, "")}` : url.pathname;
  if (target.toLowerCase() !== "pair") return null;
  const gateway = gatewayOrigin(new URLSearchParams(url.search).get("gateway") ?? "");
  if (gateway === null) return null;
  const raw = new URLSearchParams(url.hash.slice(1)).get("c");
  return { gateway, code: raw === null ? null : normalizeCode(raw) };
}

/** The Mac's short name for the pair screen: the first DNS label of the gateway host. */
export function macName(gateway: string): string {
  try {
    return new URL(gateway).hostname.split(".")[0] || gateway;
  } catch {
    return gateway;
  }
}
