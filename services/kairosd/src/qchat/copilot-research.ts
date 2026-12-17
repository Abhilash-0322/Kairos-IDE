// The QChat research reader is GET-only and public-network-only, including every redirect.
// Resolve once per hop, reject mixed public/private answers, and pin the approved IP for the
// actual connection so a DNS change cannot turn validation into a localhost request.
import { lookup } from "node:dns/promises";
import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type TcpNetConnectOpts } from "node:net";
import { MODEL_TIMEOUT_MS } from "../core-agents/model-call.js";
const CAP = 1024 * 1024;
interface Address { address: string; family: number }
interface Page { status: number; location?: string; body: string }
export interface ResearchOptions {
  /** Test seams; native gateway always uses the real resolver and pinned HTTP transport. */
  lookup?: (host: string) => Promise<Address[]>;
  request?: (url: URL, address: Address, remainingMs: number) => Promise<Page>;
}
export function isPublicResearchAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split(".").map(Number) as [number, number, number, number];
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99)
      || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
  }
  if (family !== 6) return false;
  const normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1).toLowerCase();
  // Only global unicast, excluding documentation, transition and benchmarking prefixes.
  return /^[23]/.test(normalized) && !/^(?:2001:(?:db8:|2:|:)|2002:|3fff:)/.test(normalized);
}
function pinnedRequest(url: URL, address: Address, remainingMs: number): Promise<Page> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, page?: Page) => { if (settled) return; settled = true; clearTimeout(timer); if (error !== null) reject(error); else resolve(page!); };
    const connection: RequestOptions & Pick<TcpNetConnectOpts, "autoSelectFamily"> = {
      method: "GET", agent: false, autoSelectFamily: false,
      lookup: (_host, _options, callback) => callback(null, address.address, address.family),
      headers: { accept: "text/html, text/plain, application/json", "user-agent": "Kairos-QChat/1" },
    };
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, connection, (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && typeof location === "string") { finish(null, { status, location, body: "" }); response.destroy(); return; }
      const length = Number(response.headers["content-length"]);
      if (Number.isFinite(length) && length > CAP) { finish(new Error("research page exceeds 1 MiB")); response.destroy(); return; }
      const chunks: Buffer[] = []; let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > CAP) { finish(new Error("research page exceeds 1 MiB")); response.destroy(); request.destroy(); }
        else chunks.push(chunk);
      });
      response.on("end", () => finish(null, { status, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", (error) => finish(error));
      response.on("aborted", () => finish(new Error("research page was interrupted")));
    });
    const timer = setTimeout(() => { finish(new Error("research request timed out")); request.destroy(); }, remainingMs);
    request.on("error", (error) => finish(error));
    request.end();
  });
}
async function withinDeadline<T>(work: () => Promise<T>, remainingMs: number): Promise<T> {
  if (remainingMs <= 0) throw new Error("research request timed out");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("research request timed out")), remainingMs);
    Promise.resolve().then(work).then((value) => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}
export async function fetchPublicResearch(raw: string, options: ResearchOptions = {}): Promise<string> {
  let url = new URL(raw); const start = Date.now();
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("only public HTTP(S) research URLs without credentials are allowed");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await withinDeadline(() => (options.lookup ?? ((name) => lookup(name, { all: true })))(host), MODEL_TIMEOUT_MS - (Date.now() - start));
    if (addresses.length === 0 || addresses.some((a) => a.family !== isIP(a.address) || !isPublicResearchAddress(a.address))) throw new Error("research URLs must resolve only to public network addresses");
    const remaining = MODEL_TIMEOUT_MS - (Date.now() - start);
    if (remaining <= 0) throw new Error("research request timed out");
    const page = await withinDeadline(() => (options.request ?? pinnedRequest)(url, addresses[0]!, remaining), remaining);
    if (page.location !== undefined && page.status >= 300 && page.status < 400) { url = new URL(page.location, url); continue; }
    if (page.status < 200 || page.status >= 300) throw new Error(`research HTTP ${page.status}`);
    if (Buffer.byteLength(page.body, "utf8") > CAP) throw new Error("research page exceeds 1 MiB");
    return page.body;
  }
  throw new Error("research page exceeded five redirects");
}
