// Serves the phone prototype (dist/mobile-web/, from `pnpm run build:mobile`) for
// Add to Home Screen on a phone. It binds to this Mac's Tailscale IPv4 address
// by default, so only devices on the operator's tailnet reach it, never the
// LAN or the internet. The bundle is static demo data: no coordinator, token,
// or file access sits behind it. The M12 gateway replaces this server.
//
//   node scripts/serve-mobile.mjs [--host <ip>] [--port <n>]
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../dist/mobile-web/", import.meta.url));
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".json": "application/json",
};

function option(name, fallback) {
  const at = process.argv.indexOf(name);
  return at === -1 ? fallback : process.argv[at + 1];
}

function tailscaleIp() {
  try {
    return execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8" }).trim().split("\n")[0];
  } catch {
    throw new Error("tailscale ip -4 failed; start Tailscale or pass --host");
  }
}

/** The prototype's policy; the native app's is tauri.ios.conf.json, which also allows the gateway. */
export const PROTOTYPE_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; frame-src about:; base-uri 'none'; form-action 'none'";

/** Maps a request path to a file under ROOT, or null when it escapes ROOT or is missing. */
export function resolveRequest(root, url) {
  const pathname = decodeURIComponent(new URL(url, "http://x").pathname);
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const file = normalize(join(root, rel));
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return null;
  return existsSync(file) && statSync(file).isFile() ? file : null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!existsSync(join(ROOT, "index.html"))) throw new Error("dist/mobile-web/index.html is missing; run pnpm run build:mobile first");
  const host = option("--host", null) ?? tailscaleIp();
  const port = Number(option("--port", "8765"));
  createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405).end(); return; }
    let file;
    try { file = resolveRequest(ROOT, req.url ?? "/"); } catch { file = null; }
    // One line per page or manifest load, so the operator can see the phone arrive.
    if (file !== null && /\.(html|webmanifest)$/.test(file)) console.log(`${new Date().toISOString()} ${req.socket.remoteAddress} ${req.method} ${req.url} ${req.headers["user-agent"] ?? ""}`);
    if (file === null) { res.writeHead(404, { "content-type": "text/plain" }).end("not found"); return; }
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      // HTML revalidates so a rebuilt prototype shows on the next launch; hashed assets cache.
      "cache-control": file.endsWith(".html") ? "no-cache" : "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      // The prototype runs on the demo bridge and calls nothing off its own origin.
      "content-security-policy": PROTOTYPE_CSP,
    });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).pipe(res);
  }).listen(port, host, () => {
    console.log(`kairos mobile prototype: http://${host}:${port}/`);
  });
}
