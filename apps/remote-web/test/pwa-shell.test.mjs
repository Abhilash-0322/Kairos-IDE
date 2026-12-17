// PWA installability inputs and the service worker's cache boundary
// (strategy 4.3, 6.6): the manifest, icons, and HTML are checked from source,
// and public/sw.js runs in a vm with fake worker globals to prove it never
// answers or caches /api, /ksp, or /.well-known.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url));

test("the manifest is installable: name Kairos, standalone, relative scope, 192/512/maskable PNG icons", () => {
  const manifest = JSON.parse(read("public/manifest.webmanifest"));
  assert.equal(manifest.name, "Kairos");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.equal(manifest.theme_color, "#1e1f24", "desktop palette --bg");
  const icons = manifest.icons.map((i) => `${i.sizes}:${i.purpose}:${i.type}`);
  for (const want of ["192x192:any:image/png", "512x512:any:image/png", "512x512:maskable:image/png"]) assert.ok(icons.includes(want), want);
  for (const icon of manifest.icons) {
    const bytes = read(`public/${icon.src}`);
    if (icon.type !== "image/png") continue;
    assert.deepEqual([...bytes.subarray(1, 4)].map((b) => String.fromCharCode(b)).join(""), "PNG");
    const [w, h] = icon.sizes.split("x").map(Number);
    assert.equal(bytes.readUInt32BE(16), w, `${icon.src} width`);
    assert.equal(bytes.readUInt32BE(20), h, `${icon.src} height`);
  }
});

test("index.html links the manifest and icons relatively and names no external URL", () => {
  const html = read("index.html").toString();
  assert.match(html, /<link rel="manifest" href="\.\/manifest\.webmanifest" \/>/);
  assert.match(html, /apple-touch-icon" href="\.\/icons\/apple-touch-icon\.png"/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /<style|style="/, "no inline style: the gateway CSP refuses it");
  assert.doesNotMatch(html, /<script>(?!<\/script>)/, "no inline script");
});

function loadWorker() {
  const listeners = {};
  const self = { location: new URL("https://mac.example-tailnet.ts.net:8443/sw.js"), addEventListener: (type, fn) => { listeners[type] = fn; }, skipWaiting: async () => {}, clients: { claim: async () => {} } };
  const caches = { match: async () => undefined, open: async () => ({ put: async () => {} }) };
  runInNewContext(read("public/sw.js").toString(), { self, URL, caches, fetch: async () => ({ ok: false }), Promise });
  return listeners;
}

test("the service worker leaves API, WebSocket, and well-known requests to the network", () => {
  const { fetch: onFetch } = loadWorker();
  const answered = (url, method = "GET", mode = "cors") => {
    let responded = false;
    onFetch({ request: { url, method, mode }, respondWith: (response) => { responded = true; void Promise.resolve(response).catch(() => {}); } });
    return responded;
  };
  const base = "https://mac.example-tailnet.ts.net:8443";
  for (const path of ["/api/pair", "/api/challenge", "/api/ticket", "/ksp", "/.well-known/kairos", "/sw.js", "/elsewhere"]) {
    assert.equal(answered(`${base}${path}`), false, path);
  }
  assert.equal(answered(`${base}/api/ticket`, "POST"), false);
  assert.equal(answered("https://example.com/assets/x.js"), false, "other origins");
  for (const path of ["/", "/pair", "/assets/index-abc.js", "/icons/icon-192.png", "/manifest.webmanifest"]) {
    assert.equal(answered(`${base}${path}`, "GET", path === "/" || path === "/pair" ? "navigate" : "cors"), true, path);
  }
});

test("the precache list is shell files only", () => {
  const source = read("public/sw.js").toString();
  const shell = JSON.parse(/const SHELL = (\[[^\]]*\]);/.exec(source)[1].replaceAll("'", "\""));
  assert.ok(shell.every((path) => !/api|ksp|well-known/.test(path)), JSON.stringify(shell));
});
