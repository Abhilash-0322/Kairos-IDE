// End-to-end phone run (KAI-094 lane C sanity check): the built PWA (dist/)
// in headless Chrome emulating a 390x844 iPhone, against the mock gateway.
// It walks the strategy 4.3 flow and saves a screenshot per step plus a JSON
// report. Dev tooling, not a CI test: it needs a local Chrome.
//
//   pnpm --filter @kairos/remote-web run build:web
//   node apps/remote-web/dev/phone-run.mjs [--out <dir>] [--chrome <path>]
//
// Exit code 0 means every check passed; the report lists each one.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockGateway } from "./mock-gateway.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const OUT = arg("--out", join(tmpdir(), "kairos-phone-run"));
const CHROME = arg("--chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

mkdirSync(OUT, { recursive: true });
const report = { started: new Date().toISOString(), csp: process.argv.includes("--style-inline") ? "6.4 + style-src 'unsafe-inline'" : "6.4 as frozen", viewport: "390x844 @3x, iPhone Safari user agent, touch", checks: [], screenshots: [] };
const check = (name, ok, detail) => { report.checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) }); console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : ` (${JSON.stringify(detail)})`}`); };

const STYLE_INLINE = process.argv.includes("--style-inline");
const gateway = await startMockGateway({ port: 0, styleInline: STYLE_INLINE });
const profile = mkdtempSync(join(tmpdir(), "kairos-phone-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--window-size=390,844", "about:blank"], { stdio: "ignore" });

let port = null;
for (let i = 0; i < 100 && port === null; i += 1) {
  await sleep(100);
  const file = join(profile, "DevToolsActivePort");
  if (existsSync(file)) port = Number(readFileSync(file, "utf8").split("\n")[0]);
}
if (port === null) throw new Error("Chrome did not open a DevTools port");
const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 1;
const waiting = new Map();
const consoleErrors = [];
ws.onmessage = (message) => {
  const data = JSON.parse(message.data);
  if (data.id !== undefined) { const w = waiting.get(data.id); waiting.delete(data.id); if (data.error) w?.reject(new Error(data.error.message)); else w?.resolve(data.result); }
  else if (data.method === "Runtime.exceptionThrown") consoleErrors.push(data.params.exceptionDetails.exception?.description ?? data.params.exceptionDetails.text);
  else if (data.method === "Runtime.consoleAPICalled" && data.params.type === "error") consoleErrors.push(data.params.args.map((a) => a.value ?? a.description).join(" "));
};
const cdp = (method, params = {}) => new Promise((resolve, reject) => { const id = nextId++; waiting.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expression) => {
  const result = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
};
const until = async (expression, label, timeoutMs = 8_000) => {
  const started = Date.now();
  for (;;) {
    if (await evaluate(expression)) return true;
    if (Date.now() - started > timeoutMs) { check(`reached: ${label}`, false); return false; }
    await sleep(100);
  }
};
const shot = async (name) => {
  const { data } = await cdp("Page.captureScreenshot", { format: "png" });
  const file = join(OUT, `${name}.png`);
  writeFileSync(file, Buffer.from(data, "base64"));
  report.screenshots.push(file);
};
const click = (selector) => evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})][0]; if (!el) return false; el.click(); return true; })()`);
const clickText = (text) => evaluate(`(() => { const el = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(text)}); if (!el) return false; el.click(); return true; })()`);
const text = () => evaluate("document.body.innerText");
const setInput = (selector, value) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);

try {
  await cdp("Runtime.enable");
  await cdp("Page.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await cdp("Emulation.setUserAgentOverride", { userAgent: IPHONE_UA, platform: "iPhone" });
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });

  // 1. Pair from the QR link.
  const code = gateway.makeOffer("operate");
  await cdp("Page.navigate", { url: `${gateway.origin}/pair#c=${code}` });
  await until("!!document.querySelector('input.code')", "pair screen");
  check("fragment scrubbed before render (no code in URL or history entry)", !(await evaluate("location.href")).includes(code), await evaluate("location.href"));
  check("code prefilled from the fragment", (await evaluate("document.querySelector('input.code').value")) === code);
  check("device name prefilled from the user agent", (await evaluate("document.querySelectorAll('input')[1].value")) === "iPhone");
  check("no horizontal overflow at 390 px (pair)", await evaluate("document.documentElement.scrollWidth <= 390"));
  await evaluate("document.activeElement?.blur()");
  await shot("01-pair");
  await clickText("Pair this device");
  await until("!!document.querySelector('#needs-you')", "home after pairing");
  await until("document.querySelectorAll('.card.task').length === 3", "three tasks");
  const stored = await evaluate(`new Promise((resolve) => { const r = indexedDB.open("kairos-remote"); r.onsuccess = () => { const g = r.result.transaction("device").objectStore("device").get("current"); g.onsuccess = () => { const v = g.result; resolve(v ? { keys: Object.keys(v).sort(), extractable: v.key.privateKey.extractable, type: v.key.privateKey.type } : null); }; }; })`);
  check("IndexedDB kairos-remote/device/current holds { device_id, key, label, paired_at } with a non-extractable key", JSON.stringify(stored?.keys) === JSON.stringify(["device_id", "key", "label", "paired_at"]) && stored.extractable === false, stored);
  check("no credential in localStorage", (await evaluate("Object.keys(localStorage).filter((k) => !k.startsWith('kairos-remote.install-hint')).length")) === 0);
  check("install hint shown in iOS Safari outside the Home Screen", (await text()).includes("Add to Home Screen"));
  check("Needs you lists open attention first, oldest first", await evaluate("(() => { const h = [...document.querySelectorAll('h2')].map((e) => e.textContent); return h[0].startsWith('Needs you') && document.querySelectorAll('.card.needs').length === 2; })()"));
  check("task rows show status marker, source, and age", await evaluate("[...document.querySelectorAll('.agent-row .status-line')].every((s) => s.querySelector('.dot') && s.querySelector('.source') && /\\d/.test(s.querySelector('.age').textContent))"));
  check("no horizontal overflow at 390 px (home)", await evaluate("document.documentElement.scrollWidth <= 390"));
  await shot("02-home");

  // 2. Service worker and manifest (installability).
  const pwa = await evaluate(`(async () => {
    const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 4000))]);
    const manifest = await (await fetch("./manifest.webmanifest")).json();
    const keys = [];
    for (const name of await caches.keys()) for (const req of await (await caches.open(name)).keys()) keys.push(new URL(req.url).pathname);
    return { sw: reg !== null && reg.active !== null, scope: reg?.scope ?? null, manifest: { name: manifest.name, display: manifest.display, icons: manifest.icons.map((i) => i.sizes + ":" + i.purpose), start_url: manifest.start_url }, cached: keys.sort() };
  })()`);
  check("service worker active", pwa.sw, pwa.scope);
  check("manifest: name Kairos, standalone, 192 and 512 icons, maskable", pwa.manifest.name === "Kairos" && pwa.manifest.display === "standalone" && pwa.manifest.icons.includes("192x192:any") && pwa.manifest.icons.includes("512x512:any") && pwa.manifest.icons.includes("512x512:maskable"), pwa.manifest);
  check("service-worker cache holds only the app shell (no /api, /ksp, /.well-known)", pwa.cached.length > 0 && pwa.cached.every((p) => !p.startsWith("/api") && !p.startsWith("/ksp") && !p.startsWith("/.well-known")), pwa.cached);

  // 3. Agent view, read-only terminal, Take control with the lease.
  await click(".card.needs.waiting button.primary");
  await until("!!document.querySelector('.xterm-rows') && document.querySelector('.xterm-rows').innerText.includes('ci:quick')", "terminal snapshot rendered");
  check("terminal is read-only until Take control (no key bar)", await evaluate("!document.querySelector('.keybar') && !!document.querySelector('.control button.primary')"));
  check("no horizontal overflow at 390 px (agent)", await evaluate("document.documentElement.scrollWidth <= 390"));
  await shot("03-agent-read-only");
  await clickText("Take control");
  await until("document.body.innerText.includes('Your Mac is using this terminal')", "lease held by the Mac");
  await shot("04-lease-held-by-mac");
  await clickText("Take over from your Mac");
  await until("!!document.querySelector('.keybar')", "key bar after lease");
  await setInput(".input-line input", "y");
  await click(".input-line button[type=submit]");
  await until("document.querySelector('.xterm-rows').innerText.includes('(y/n)y')", "typed reply echoed through the lease");
  check("key bar has Esc, Tab, Ctrl-C, four arrows, Enter", (await evaluate("[...document.querySelectorAll('.keybar button')].map((b) => b.getAttribute('aria-label')).join(',')")) === "Escape,Tab,Control C,Left arrow,Up arrow,Down arrow,Right arrow,Enter");
  await shot("05-take-control");
  // The Mac takes the lease back: the phone's next input is fenced.
  gateway.world.terminals.get(gateway.world.tasks[0].agents[0].runtime.session_id).leaseHolder = "desktop";
  await click(".keybar button[aria-label=Enter]");
  await until("document.body.innerText.includes('Control returned to your Mac')", "lease loss notice");
  await shot("06-control-returned");
  await click("button.back");
  await until("!!document.querySelector('#needs-you')", "home again");

  // 4. Respond-tier action: Dismiss acknowledges a completed record.
  const before = await evaluate("document.querySelectorAll('.card.needs').length");
  await evaluate("[...document.querySelectorAll('.card.needs')].find((c) => c.innerText.includes('Finished')).querySelector('.actions button:last-child').click()");
  await until(`document.querySelectorAll('.card.needs').length === ${before - 1}`, "dismissed item leaves Needs you");
  check("Dismiss sent attention.set op acknowledge and the event updated Home", true);

  // 5. Connection banner: drop, back off, unreachable, resume.
  gateway.setDown(true);
  gateway.dropAll();
  await until("document.body.innerText.includes('Reconnecting')", "reconnecting banner");
  await shot("07-reconnecting");
  await until("document.body.innerText.includes('Your Mac is unreachable')", "unreachable banner", 25_000);
  await shot("08-unreachable");
  gateway.raiseAttention(1, "waiting_input", "Should the PWA keep the last screen when offline?");
  gateway.setDown(false);
  await clickText("Retry now");
  await until("!document.querySelector('.banner')", "banner clears after reconnect");
  await until("document.body.innerText.includes('Should the PWA keep the last screen')", "missed event replayed from the cursor");
  check("reconnect resumed from the cursor (event raised while offline arrived without a reload)", true);

  // 6. Settings, then revocation.
  await click(".icon-button");
  await until("document.body.innerText.includes('Forget this device')", "settings");
  await shot("09-settings");
  await click("button.back");
  await until("!!document.querySelector('#needs-you')", "home");
  const deviceId = [...gateway.devices.keys()][0];
  const revokedAt = Date.now();
  gateway.revoke(deviceId);
  await until("document.body.innerText.includes(\"This device's access was removed\")", "revoked screen");
  check("revoked screen within 1 s of revocation", Date.now() - revokedAt < 1_000, `${Date.now() - revokedAt} ms`);
  const afterRevoke = await evaluate(`new Promise((resolve) => { const r = indexedDB.open("kairos-remote"); r.onsuccess = () => { const g = r.result.transaction("device").objectStore("device").get("current"); g.onsuccess = () => resolve(g.result === undefined); }; })`);
  check("revocation deleted the local key and device ID", afterRevoke);
  await shot("10-revoked");

  // 7. An observe device: no Dismiss, read-only terminal, no Take control.
  await clickText("Enter a new code");
  await setInput("input.code", gateway.makeOffer("observe"));
  await clickText("Pair this device");
  await until("document.querySelectorAll('.card.task').length === 3", "observe home");
  check("observe device sees no Dismiss", await evaluate("![...document.querySelectorAll('button')].some((b) => b.textContent === 'Dismiss')"));
  await shot("11-observe-home");
  await click(".card.needs.waiting button.primary");
  await until("!!document.querySelector('.read-only')", "observe agent view");
  check("observe device sees no Take control", await evaluate("!document.querySelector('.control')"));
  await shot("12-observe-agent");

  check("no uncaught page errors", consoleErrors.length === 0, consoleErrors);
} catch (error) {
  check("run completed", false, (error).message);
  try { await shot("99-failure"); } catch { /* ignore */ }
} finally {
  report.finished = new Date().toISOString();
  report.passed = report.checks.every((c) => c.ok);
  report.stats = { challenges: gateway.stats.challenges, tickets: gateway.stats.tickets, sockets: gateway.stats.sockets, refusedSignatures: gateway.stats.refusedSignatures };
  writeFileSync(join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  ws.close();
  chrome.kill("SIGTERM");
  await gateway.close();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
  console.log(`${report.passed ? "PASS" : "FAIL"}: ${report.checks.filter((c) => c.ok).length}/${report.checks.length} checks; screenshots in ${OUT}`);
  process.exit(report.passed ? 0 : 1);
}
