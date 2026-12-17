// Real-browser regression for KAI-150 phone canvas navigation: pinch zoom, two-finger
// pan, and one-finger scroll over the sandboxed prototype frame, without accidental edits.
// Touches are real CDP touch events (Input.dispatchTouchEvent) on a mobile-emulated page,
// so they reach the editor in the opaque-origin frame. Chrome emulation does
// not replace a physical iPhone/WebKit gesture check.
//
//   node scripts/qa/canvas-mobile-navigation.mjs [--root <checkout>] [--only editor|screen] [--shots <dir>]
//
// --root   the checkout under test (default: this script's checkout). Its
//          packages/domain/src/canvas-editor.js runs in the frame, and its
//          apps/desktop/src/renderer/mobile/PrototypeScreen.tsx is the screen layer.
// --only   run one layer. "editor": a minimal host page and the editor protocol
//          (uc:set-view-navigation in; uc:view-gesture and uc:view-pan out).
//          "screen": the real PrototypeScreen (bundled with Vite over a fake
//          bridge, frame served by a local https "gateway"): host scale anchored
//          at the pinch midpoint, pan, and the +/-/Fit zoom controls.
// --shots  write a PNG per screen-layer step into this directory.
//
// No dependency beyond Chrome and, for the screen layer, the repository's Vite
// and React (apps/desktop/node_modules of --root, or of the canonical checkout).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';

const option = (name) => { const index = process.argv.indexOf(name); return index < 0 ? null : process.argv[index + 1]; };
const ROOT = resolve(option('--root') ?? fileURLToPath(new URL('../..', import.meta.url)));
const ONLY = option('--only');
const SHOTS = option('--shots');
const editorSource = readFileSync(join(ROOT, 'packages/domain/src/canvas-editor.js'), 'utf8');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const failures = [];
const passes = [];
/** Runs one named case; a failing case is recorded and the run continues, so one report shows every gap. */
async function check(name, body) {
  try { await body(); passes.push(name); console.log(`PASS ${name}`); }
  catch (error) { failures.push({ name, error }); console.log(`FAIL ${name}\n     ${String(error.message).split('\n').join('\n     ')}`); }
}

// ---- the mockup ---------------------------------------------------------------------
// 393 wide (M19's phone preset), taller than any stage so the page itself scrolls, with a
// nested scroller (#nest) and blank space between the cards. Every scroll is reported to
// the host as { source: "qa-probe" } so the harness can see native scrolling in the frame.
const FIXTURE = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Navigation fixture</title>
<style>body{margin:0;min-height:2400px;font:16px sans-serif;background:#fff}.card{position:absolute;width:100px;height:80px;background:#bdd9ff}
#a{left:40px;top:60px}#b{left:220px;top:60px}#nest{position:absolute;left:40px;top:320px;width:300px;height:200px;overflow:auto;background:#f4f4f4}
#nestInner{height:1200px;background:linear-gradient(#f4f4f4,#ddd)}#tail{position:absolute;left:40px;top:2300px;width:200px;height:40px;background:#cfc}</style></head>
<body><div id="a" class="card">Card A</div><div id="b" class="card">Card B</div><div id="nest"><div id="nestInner">Nested scroller</div></div><div id="tail">Bottom</div>
<script>(function(){var t=null;function report(){t=null;var n=document.getElementById('nest');parent.postMessage({source:'qa-probe',scrollY:window.scrollY,nestTop:n.scrollTop,a:document.getElementById('a').getBoundingClientRect().left},'*')}
addEventListener('scroll',function(){if(!t)t=setTimeout(report,30)},true);addEventListener('message',function(e){if(e.data&&e.data.qa==='probe')report()});})();</script>
<script>window.__kairosCanvasTransport="postMessage";window.__kairosCanvasToParent=function(m){window.parent.postMessage(m,"*")};</script>
<script src="editor.js"></script></body></html>`;

// ---- Chrome over CDP ------------------------------------------------------------------
async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), 'kai150-touch-'));
  const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--no-first-run', '--disable-extensions',
    '--ignore-certificate-errors', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  const endpoint = await new Promise((resolveEndpoint, reject) => {
    chrome.stderr.on('data', (data) => { stderr += data; const m = stderr.match(/DevTools listening on ws:\/\/127.0.0.1:(\d+)/); if (m) resolveEndpoint(`http://127.0.0.1:${m[1]}`); });
    chrome.on('error', reject); chrome.on('exit', () => reject(new Error(stderr)));
  });
  const pages = await (await fetch(`${endpoint}/json/list`)).json();
  const socket = new WebSocket(pages.find((p) => p.type === 'page').webSocketDebuggerUrl); await once(socket, 'open');
  let id = 0; const waiting = new Map(); const errors = [];
  socket.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text + ': ' + (msg.params.exceptionDetails.exception?.description ?? ''));
    if (!msg.id) return; const done = waiting.get(msg.id); waiting.delete(msg.id);
    if (msg.error) done.reject(new Error(JSON.stringify(msg.error))); else done.resolve(msg.result);
  });
  const call = (method, params = {}) => new Promise((ok, reject) => { const seq = ++id; waiting.set(seq, { resolve: ok, reject }); socket.send(JSON.stringify({ id: seq, method, params })); });
  const evaluate = async (expression) => { const out = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (out.exceptionDetails) throw new Error(JSON.stringify(out.exceptionDetails)); return out.result.value; };
  const close = async () => { socket.close(); chrome.kill(); await once(chrome, 'exit').catch(() => {}); rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); };
  await call('Runtime.enable'); await call('Page.enable');
  return { call, evaluate, errors, close };
}

/** Real touches. Each step sends every finger still down; ids stay stable across a gesture. */
function touchApi(call) {
  const points = (fingers) => fingers.map(([x, y], i) => ({ x, y, id: i + 1, radiusX: 4, radiusY: 4, force: 1 }));
  // A dispatch can return before Chrome delivers a coalesced move: wait two animation frames (and a short
  // beat for the out-of-process frame) so every step lands before the next one is sent.
  const frame = async () => {
    await call('Runtime.evaluate', { expression: 'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))', awaitPromise: true });
    await sleep(8);
  };
  return {
    async start(fingers) { await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(fingers) }); await frame(); },
    async move(fingers) { await call('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(fingers) }); await frame(); },
    async end() { await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await frame(); },
    async cancel() { await call('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }); await frame(); },
    /** One or more fingers from `from` to `to` (same length) in `steps` moves, then lifted unless `lift` is false. */
    async gesture(from, to, steps = 8, lift = true) {
      await this.start(from);
      for (let s = 1; s <= steps; s++) await this.move(from.map(([x, y], i) => [x + (to[i][0] - x) * s / steps, y + (to[i][1] - y) * s / steps]));
      if (lift) await this.end();
    },
    async tap(x, y) { await this.start([[x, y]]); await this.end(); await sleep(60); },
  };
}

const near = (actual, expected, tolerance, message) => assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, `${message}: got ${actual}, expected ${expected} ±${tolerance}`);

// ---- layer 1: the editor protocol in a minimal host -------------------------------------
async function editorLayer() {
  const server = createServer((req, res) => {
    if (req.url === '/frame/editor.js') { res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); res.end(editorSource); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/frame/index.html') { res.setHeader('Content-Security-Policy', 'sandbox allow-scripts'); res.end(FIXTURE); return; }
    // The host: the frame at (20, 30), optionally CSS-scaled like the phone's stage.
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#222;overflow:hidden}
#wrap{position:absolute;left:20px;top:30px;width:393px;height:700px;overflow:hidden}iframe{border:0;width:393px;height:700px;transform-origin:0 0;background:#fff}</style>
<div id="wrap"><iframe sandbox="allow-scripts" src="/frame/index.html"></iframe></div>
<script>window.qa=[];addEventListener('message',e=>{if(e.source===document.querySelector('iframe').contentWindow)qa.push(e.data)});
window.send=msg=>document.querySelector('iframe').contentWindow.postMessage({source:'kairos-canvas-host',msg},'*');
window.setScale=s=>{const f=document.querySelector('iframe');f.style.transform=s===1?'none':'scale('+s+')';send({type:'uc:set-view-navigation',enabled:true,scale:s})};</script>`);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = await launchChrome();
  const { call, evaluate } = browser;
  const touch = touchApi(call);
  try {
    await call('Emulation.setDeviceMetricsOverride', { width: 844, height: 760, deviceScaleFactor: 2, mobile: true });
    await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    const until = async (expression, what) => {
      // A poll that runs while the next page is still loading may throw; that is "not yet".
      for (let n = 0; n < 150; n++) { if (await evaluate(expression).catch(() => false)) return; await sleep(20); }
      throw new Error(`timed out waiting for ${what ?? expression}; last messages ${await evaluate('JSON.stringify(qa.slice(-6))')}`);
    };
    const editorMsgs = (type) => evaluate(`qa.filter(d=>d&&d.source==='kairos-canvas'&&d.msg.type===${JSON.stringify(type)}).map(d=>d.msg)`);
    const lastEdits = async () => (await editorMsgs('uc:edits')).at(-1)?.edits ?? [];
    const lastSelection = async () => (await editorMsgs('uc:selection')).at(-1)?.selection ?? null;
    const probe = async () => { await evaluate('(qa.push({mark:1}),document.querySelector("iframe").contentWindow.postMessage({qa:"probe"},"*"))'); await until('qa.at(-1)?.source==="qa-probe"', 'qa-probe'); return evaluate('qa.at(-1)'); };
    const mark = () => evaluate('qa.length');
    const since = (from, type) => evaluate(`qa.slice(${from}).filter(d=>d&&d.source==='kairos-canvas'&&d.msg.type===${JSON.stringify(type)}).map(d=>d.msg)`);
    // Page coords of a point given in frame client coords at host scale s.
    const FX = 20, FY = 30;
    let scale = 1;
    const at = (x, y) => [FX + x * scale, FY + y * scale];
    const load = async (s = 1) => {
      scale = s;
      await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
      await until('qa.some(d=>d&&d.source==="kairos-canvas"&&d.msg.type==="uc:ready")', 'uc:ready');
      await evaluate(`setScale(${s})`); await sleep(50);
    };
    /** Each case starts unselected, scrolled to the top, with no edits and no finger down. */
    // A reload, not uc:reset: a gesture that moved the DOM without recording an edit would survive a reset.
    const fresh = async () => { await touch.end().catch(() => {}); await load(scale); };
    const noEditsSince = async (from, what) => {
      const edits = (await since(from, 'uc:edits')).filter((m) => m.edits.length > 0);
      assert.equal(edits.length, 0, `${what}: the editor recorded edits ${JSON.stringify(edits.at(-1)?.edits)}`);
    };

    await load(1);
    await check('editor: real touches reach the sandboxed frame (tap selects #a)', async () => {
      await fresh();
      await touch.tap(...at(90, 100));
      assert.equal((await lastSelection())?.selector, '#a', 'tap on card A selects it');
    });
    await check('editor: pinch emits uc:view-gesture start/move/end, midpoint in frame client coords, ratio scale, no edit', async () => {
      await fresh();
      await evaluate('send({type:"uc:deselect"})'); await sleep(40);
      const from = mark(); const m0 = await from;
      // Midpoint (190, 220) in frame coords, blank space; fingers 80 px apart grow to 200 (ratio 2.5).
      await touch.gesture([at(150, 220), at(230, 220)], [at(90, 220), at(290, 220)]);
      await sleep(60);
      const g = await since(m0, 'uc:view-gesture');
      assert.ok(g.length >= 3, `expected start/move/end, got ${JSON.stringify(g)}`);
      assert.equal(g[0].phase, 'start'); assert.equal(g.at(-1).phase, 'end');
      assert.ok(g.some((m) => m.phase === 'move'), 'at least one move');
      near(g[0].x, 190, 2, 'start x is the midpoint in frame client coords'); near(g[0].y, 220, 2, 'start y');
      const last = g.filter((m) => m.phase === 'move').at(-1);
      near(last.scale, 2.5, 0.05, 'ratio scale at the end of the pinch'); near(last.dx, 0, 2, 'symmetric pinch has no pan dx'); near(last.dy, 0, 2, 'dy');
      await noEditsSince(m0, 'pinch');
      assert.equal(await lastSelection(), null, 'pinch did not select anything');
    });
    await check('editor: two-finger pan reports dx/dy in screen CSS px at host scale 1', async () => {
      await fresh();
      const m0 = await mark();
      await touch.gesture([at(150, 220), at(230, 220)], [at(190, 250), at(270, 250)]);
      await sleep(60);
      const moves = (await since(m0, 'uc:view-gesture')).filter((m) => m.phase === 'move');
      assert.ok(moves.length > 0, 'pan emitted moves');
      near(moves.at(-1).dx, 40, 2, 'dx'); near(moves.at(-1).dy, 30, 2, 'dy'); near(moves.at(-1).scale, 1, 0.02, 'pan keeps ratio 1');
      await noEditsSince(m0, 'two-finger pan');
    });
    await check('editor: one finger on blank canvas scrolls the frame, no marquee, no edit', async () => {
      await fresh();
      const before = await probe(); const m0 = await mark();
      await touch.gesture([at(190, 600)], [at(190, 300)], 10);
      await sleep(150);
      const after = await probe();
      near(after.scrollY - before.scrollY, 300, 6, `the page follows the finger 1:1 at host scale 1 (scrollY ${before.scrollY} -> ${after.scrollY})`);
      await noEditsSince(m0, 'one-finger scroll');
      assert.equal(await lastSelection(), null, 'one-finger scroll did not box-select');
      await evaluate('send({type:"uc:scroll-to",x:0,y:0})'); await sleep(80);
    });
    await check('editor: one finger on an unselected nested scroller scrolls it, no edit', async () => {
      await fresh();
      const before = await probe(); const m0 = await mark();
      await touch.gesture([at(190, 480)], [at(190, 360)], 10);
      await sleep(150);
      const after = await probe();
      assert.ok(after.nestTop > before.nestTop + 50, `nested scroller scrolled: ${before.nestTop} -> ${after.nestTop}`);
      await noEditsSince(m0, 'nested scroll');
      assert.equal(await lastSelection(), null, 'nested scroll did not select');
    });
    await check('editor: one-finger scroll past the frame bottom emits uc:view-pan in screen px', async () => {
      await fresh();
      await evaluate('send({type:"uc:scroll-to",x:0,y:5000})'); await sleep(150);
      const m0 = await mark();
      await touch.gesture([at(190, 250)], [at(190, 150)], 10);
      await sleep(120);
      const pans = await since(m0, 'uc:view-pan');
      assert.ok(pans.length > 0, 'leftover scroll became uc:view-pan');
      const dy = pans.reduce((sum, m) => sum + m.dy, 0);
      // Scroll-delta sign, as scrollBy takes it: a finger moving up asks the host to scroll down (dy > 0).
      assert.ok(dy > 30 && dy <= 101, `leftover pan dy sums to the unconsumed finger travel (finger 100 px up, so 0 < dy ≤ 100): ${dy}`);
      await noEditsSince(m0, 'leftover pan');
      await evaluate('send({type:"uc:scroll-to",x:0,y:0})'); await sleep(80);
    });
    await check('editor: one finger on the selected element drags it (a move edit, no navigation)', async () => {
      await fresh();
      await touch.tap(...at(90, 100)); assert.equal((await lastSelection())?.selector, '#a');
      const m0 = await mark();
      await touch.gesture([at(90, 100)], [at(130, 120)], 8);
      await sleep(80);
      const edits = await lastEdits();
      assert.equal(edits.at(-1)?.kind, 'transform', `drag recorded a transform: ${JSON.stringify(edits.at(-1))}`);
      assert.equal((await since(m0, 'uc:view-gesture')).length + (await since(m0, 'uc:view-pan')).length, 0, 'drag did not navigate');
      near((await probe()).a, 80, 2, 'card A moved 40 px right');
      await evaluate('send({type:"uc:reset"})'); await sleep(60);
    });
    await check('editor: a pinch that starts on the selected element and is cancelled leaves no edit', async () => {
      await fresh();
      await touch.tap(...at(90, 100)); assert.equal((await lastSelection())?.selector, '#a');
      const editsBefore = (await lastEdits()).length; const m0 = await mark();
      // First finger lands on the selected card and moves (a drag would begin), then the second lands.
      await touch.start([at(90, 100)]); await touch.move([at(96, 104)]);
      await touch.start([at(96, 104), at(200, 200)]);
      for (let s = 1; s <= 5; s++) await touch.move([at(96 - 8 * s, 104 - 8 * s), at(200 + 8 * s, 200 + 8 * s)]);
      await touch.cancel(); await sleep(80);
      assert.equal((await lastEdits()).length, editsBefore, `no edit after the cancelled pinch: ${JSON.stringify((await lastEdits()).at(-1))}`);
      near((await probe()).a, 40, 1, 'card A is back where it was');
      const g = await since(m0, 'uc:view-gesture');
      if (g.length > 0) assert.equal(g.at(-1).phase, 'end', `a started view gesture is closed: ${JSON.stringify(g.at(-1))}`);
    });
    await check('editor: a completed pinch that starts on the selected element leaves no edit', async () => {
      await fresh();
      const editsBefore = (await lastEdits()).length; const m0 = await mark();
      await touch.start([at(90, 100)]); await touch.move([at(94, 102)]);
      await touch.start([at(94, 102), at(200, 200)]);
      for (let s = 1; s <= 5; s++) await touch.move([at(94 - 6 * s, 102 - 6 * s), at(200 + 6 * s, 200 + 6 * s)]);
      await touch.end(); await sleep(80);
      assert.equal((await lastEdits()).length, editsBefore, 'no edit after the pinch');
      near((await probe()).a, 40, 1, 'card A did not move');
      assert.ok((await since(m0, 'uc:view-gesture')).length > 0, 'the pinch still navigated');
    });
    await load(0.5);
    await check('editor: at host scale 0.5, start x/y stay in frame client coords and pan dx/dy in screen px', async () => {
      await fresh();
      const m0 = await mark();
      await touch.gesture([at(150, 300), at(230, 300)], [[at(150, 300)[0] + 40, at(150, 300)[1] + 20], [at(230, 300)[0] + 40, at(230, 300)[1] + 20]]);
      await sleep(60);
      const g = await since(m0, 'uc:view-gesture');
      assert.ok(g.length >= 3, `gesture messages: ${JSON.stringify(g)}`);
      near(g[0].x, 190, 2, 'start x in frame client coords'); near(g[0].y, 300, 2, 'start y');
      const last = g.filter((m) => m.phase === 'move').at(-1);
      near(last.dx, 40, 2, 'dx in screen CSS px (not frame px)'); near(last.dy, 20, 2, 'dy in screen CSS px'); near(last.scale, 1, 0.02, 'ratio');
      await noEditsSince(m0, 'scaled pan');
    });
    assert.deepEqual(browser.errors, [], 'no uncaught browser errors');
  } finally {
    await browser.close(); server.closeAllConnections(); server.close();
  }
}

// ---- layer 2: the real PrototypeScreen ------------------------------------------------
function findModules() {
  const candidates = [join(ROOT, 'apps/desktop/node_modules')];
  try { candidates.push(join(dirname(execFileSync('git', ['-C', ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim()), 'apps/desktop/node_modules')); } catch { /* not a git checkout */ }
  const found = candidates.find((dir) => existsSync(join(dir, 'vite')) && existsSync(join(dir, 'react')));
  if (!found) throw new Error(`no apps/desktop/node_modules with vite and react under ${candidates.join(' or ')}; run pnpm install`);
  return found;
}

async function screenLayer() {
  const modules = findModules();
  const work = mkdtempSync(join(tmpdir(), 'kai150-screen-'));
  // A self-signed cert for the local "gateway": PrototypeScreen only frames https gateway origins.
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', join(work, 'key.pem'), '-out', join(work, 'cert.pem')], { stdio: 'ignore' });
  const gateway = createHttpsServer({ key: readFileSync(join(work, 'key.pem')), cert: readFileSync(join(work, 'cert.pem')) }, (req, res) => {
    if (req.url.endsWith('/editor.js')) { res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); res.end(editorSource); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Content-Security-Policy', 'sandbox allow-scripts');
    res.end(FIXTURE);
  });
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening');
  const gatewayOrigin = `https://127.0.0.1:${gateway.address().port}`;
  const renderer = join(ROOT, 'apps/desktop/src/renderer');
  writeFileSync(join(work, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><div id="root"></div><script type="module" src="./entry.tsx"></script>');
  writeFileSync(join(work, 'entry.tsx'), `
import { createRoot } from "react-dom/client";
import "${renderer}/styles.ts";
import { PrototypeScreen } from "${renderer}/mobile/PrototypeScreen.tsx";
const session = { task_id: "T1", key: "k1", task_key: "KAI-150", title: "Navigation fixture", file: "/fixture.html", viewport: "mobile", status: "open", revision: 1, draft_revision: 0, presence: "listening", agent_name: "QA", chat: [] };
const answers: Record<string, unknown> = {
  "canvas.list": { sessions: [session] }, "canvas.get": { session },
  "canvas.read": { html: "", sha256: "ab".repeat(32), offset: 0, total: 0, done: true },
  "canvas.draft.get": { draft: null }, "canvas.draft.put": { draft: { revision: 1 } },
  "canvas.frame": { path: "/canvas/frame/qaToken/index.html", expires_at: "2099-01-01T00:00:00Z" },
};
const w = window as unknown as { kspCalls: string[] };
w.kspCalls = [];
const bridge = { ksp: { call: async (type: string, body: Record<string, unknown>) => {
  w.kspCalls.push(type);
  if (type === "canvas.watch") {
    if (body["wait_ms"] === 0) return structuredClone({ session, artifact_sha256: "ab".repeat(32) });
    return new Promise(() => {});
  }
  if (!(type in answers)) throw new Error("unexpected " + type);
  return structuredClone(answers[type]);
} } };
document.documentElement.classList.add("m-root");
createRoot(document.getElementById("root")!).render(<div className="m-shell"><PrototypeScreen sessions={[]} actionsEnabled bridge={bridge as never} gatewayOrigin=${JSON.stringify(gatewayOrigin)} /></div>);
`);
  const { build } = await import(pathToFileURL(join(modules, 'vite/dist/node/index.js')).href);
  const domain = join(ROOT, 'packages/domain/src');
  const out = join(work, 'dist');
  await build({
    root: work, configFile: false, logLevel: 'error', clearScreen: false, base: './',
    build: { outDir: out, emptyOutDir: true, minify: false, sourcemap: false },
    resolve: { alias: [
      { find: /^@kairos\/domain\/(.*)$/, replacement: `${domain}/$1.ts` },
      // Other bare imports (react, react-dom, @xterm, dockview-react CSS) come from the found node_modules,
      // since a feature worktree under .worktrees/ has none of its own.
      { find: /^(react|react-dom|@xterm\/xterm|dockview-react)(\/.*)?$/, replacement: `${modules}/$1$2` },
    ] },
  });
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
  const site = createServer((req, res) => {
    const file = join(out, req.url === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]).slice(1));
    if (!file.startsWith(out) || !existsSync(file)) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', TYPES[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream'); res.end(readFileSync(file));
  });
  site.listen(0, '127.0.0.1'); await once(site, 'listening');
  const pageUrl = `http://127.0.0.1:${site.address().port}/`;
  const browser = await launchChrome();
  const { call, evaluate } = browser;
  const touch = touchApi(call);
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  const shot = async (name) => { if (!SHOTS) return; const out = await call('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(out.data, 'base64')); };
  try {
    await call('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 3, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } });
    await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await call('Page.addScriptToEvaluateOnNewDocument', { source: 'window.qa=[];addEventListener("message",e=>qa.push(e.data))' });
    await call('Page.navigate', { url: pageUrl });
    const until = async (expression, what) => {
      for (let n = 0; n < 300; n++) { if (await evaluate(expression).catch(() => false)) return; await sleep(25); }
      throw new Error(`timed out waiting for ${what ?? expression}; calls ${await evaluate('JSON.stringify(window.kspCalls)')}; text ${await evaluate('document.body.innerText.slice(0,300)')}`);
    };
    await until('qa.some(d=>d&&d.source==="kairos-canvas"&&d.msg.type==="uc:ready")', 'the frame editor to say uc:ready');
    await until('!!document.querySelector(".m-proto-stage iframe")', 'the frame');
    await sleep(300);
    await shot('screen-0-ready');
    /** The frame's on-screen box and its effective host scale (rendered width / layout width). */
    const frameView = () => evaluate('(()=>{const f=document.querySelector(".m-proto-stage iframe");const r=f.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,scale:r.width/f.offsetWidth}})()');
    const editsShown = () => evaluate('!!document.querySelector(".m-canvas-edits")');
    const navOptIn = () => evaluate('qa.length'); // marker only; the opt-in is posted host->frame and not visible here
    void navOptIn;
    const button = (pattern) => evaluate(`(()=>{const re=new RegExp(${JSON.stringify(pattern)},'i');const b=[...document.querySelectorAll('button')].find(b=>re.test(b.getAttribute('aria-label')??'')||re.test(b.textContent.trim()));if(!b)return null;b.click();return b.getAttribute('aria-label')||b.textContent.trim()})()`);
    const stageBox = () => evaluate('document.querySelector(".m-proto-stage").getBoundingClientRect().toJSON()');
    const fit = await frameView();
    const stage = await stageBox();
    console.log(`     stage ${JSON.stringify(stage)} frame ${JSON.stringify(fit)}`);
    // The frame point under screen point (sx, sy), in frame client coords.
    const toFrame = (v, sx, sy) => [(sx - v.x) / v.scale, (sy - v.y) / v.scale];

    await check('screen: pinch on the frame zooms the host, anchored at the pinch midpoint, without an edit', async () => {
      const v0 = await frameView();
      const mx = Math.round(v0.x + Math.min(v0.width, stage.width) * 0.5), my = Math.round(stage.y + stage.height * 0.55);
      const anchor = toFrame(v0, mx, my);
      await touch.gesture([[mx - 40, my], [mx + 40, my]], [[mx - 80, my], [mx + 80, my]], 10);
      await sleep(300);
      const v1 = await frameView();
      near(v1.scale / v0.scale, 2, 0.1, 'host scale follows the pinch ratio (80 -> 160 px apart)');
      const back = [v1.x + anchor[0] * v1.scale, v1.y + anchor[1] * v1.scale];
      near(back[0], mx, 3, 'the frame point under the midpoint stays under it (x)'); near(back[1], my, 3, 'and (y)');
      assert.equal(await editsShown(), false, 'no edits not yet sent after the pinch');
      await shot('screen-1-pinched');
    });
    await check('screen: two-finger pan moves the zoomed frame by the finger travel', async () => {
      const v0 = await frameView();
      const mx = Math.round(stage.x + stage.width * 0.5), my = Math.round(stage.y + stage.height * 0.5);
      await touch.gesture([[mx - 40, my], [mx + 40, my]], [[mx - 70, my - 20], [mx + 10, my - 20]], 10);
      await sleep(300);
      const v1 = await frameView();
      near(v1.scale / v0.scale, 1, 0.03, 'pan keeps the scale');
      near(v1.x - v0.x, -30, 3, 'frame moved left with the fingers'); near(v1.y - v0.y, -20, 3, 'frame moved up with the fingers');
      assert.equal(await editsShown(), false, 'no edits after the pan');
      await shot('screen-2-panned');
    });
    await check('screen: zoom controls + / - / Fit', async () => {
      const v0 = await frameView();
      const plus = await button('^(\\+|zoom in)$'); assert.ok(plus, 'a + / Zoom in button'); await sleep(250);
      const v1 = await frameView(); assert.ok(v1.scale > v0.scale * 1.05, `+ zooms in: ${v0.scale} -> ${v1.scale}`);
      const minus = await button('^(−|-|zoom out)$'); assert.ok(minus, 'a - / Zoom out button'); await sleep(250);
      const v2 = await frameView(); assert.ok(v2.scale < v1.scale * 0.95, `- zooms out: ${v1.scale} -> ${v2.scale}`);
      const fitButton = await button('^(fit|zoom to fit|fit to screen)$'); assert.ok(fitButton, 'a Fit button'); await sleep(250);
      const v3 = await frameView();
      near(v3.scale, fit.scale, 0.02, 'Fit returns to the fitted scale'); near(v3.x, fit.x, 3, 'Fit returns to the fitted x'); near(v3.y, fit.y, 3, 'and y');
      await shot('screen-3-fit');
    });
    await check('screen: one finger on blank canvas scrolls inside the frame, no edit', async () => {
      const v = await frameView();
      const sx = Math.round(v.x + 190 * v.scale), y0 = Math.round(stage.y + stage.height * 0.8), y1 = Math.round(stage.y + stage.height * 0.2);
      const m0 = await evaluate('qa.length');
      await touch.gesture([[sx, y0]], [[sx, y1]], 10);
      await sleep(200);
      await evaluate('document.querySelector(".m-proto-stage iframe").contentWindow.postMessage({qa:"probe"},"*")'); await sleep(150);
      const probeMsg = await evaluate(`qa.slice(${m0}).filter(d=>d&&d.source==='qa-probe').at(-1)`);
      assert.ok(probeMsg && probeMsg.scrollY > 50, `the frame page scrolled: ${JSON.stringify(probeMsg)}`);
      assert.equal(await editsShown(), false, 'no edits after the scroll');
    });
    await check('screen: a cancelled pinch leaves no edit and no stuck gesture', async () => {
      const v = await frameView();
      const ax = Math.round(v.x + 90 * v.scale), ay = Math.round(v.y + 100 * v.scale);
      await touch.start([[ax, ay]]); await touch.move([[ax + 5, ay + 4]]);
      await touch.start([[ax + 5, ay + 4], [ax + 120, ay + 80]]);
      for (let s = 1; s <= 4; s++) await touch.move([[ax + 5 - 6 * s, ay + 4 - 6 * s], [ax + 120 + 6 * s, ay + 80 + 6 * s]]);
      await touch.cancel(); await sleep(250);
      assert.equal(await editsShown(), false, 'no edits after the cancelled pinch');
      const after = await frameView();
      await touch.gesture([[ax, ay + 200]], [[ax, ay + 100]], 4); await sleep(150);
      const later = await frameView();
      near(later.scale, after.scale, 0.01, 'a later one-finger scroll does not keep zooming (gesture closed)');
    });
    await check('screen: zoomed one-finger scroll keeps the content under the finger, with small finger-like moves', async () => {
      // Phones deliver many 1-3 px moves; at a non-integer zoom each is a fractional frame scroll.
      // Content must still follow the finger (sub-pixel remainders carried, not rounded away).
      const results = [];
      for (const [plus, steps] of [[2, 60], [5, 120]]) {
        await button('^(fit|zoom to fit|fit to screen)$'); await sleep(250);
        for (let i = 0; i < plus; i++) { await button('^(\\+|zoom in)$'); await sleep(200); }
        // Page scrolled to 600: under the finger is only blank space (#nest ends at 520, #tail starts at 2300).
        await evaluate('document.querySelector(".m-proto-stage iframe").contentWindow.postMessage({source:"kairos-canvas-host",msg:{type:"uc:scroll-to",x:0,y:600}},"*")'); await sleep(200);
        const v = await frameView();
        await evaluate('document.querySelector(".m-proto-stage iframe").contentWindow.postMessage({qa:"probe"},"*")'); await sleep(150);
        const m0 = await evaluate('qa.length');
        const before = await evaluate('qa.filter(d=>d&&d.source==="qa-probe").at(-1)');
        const sx = Math.round(Math.max(stage.x + 20, Math.min(stage.x + stage.width - 20, v.x + 190 * v.scale))), y0 = Math.round(stage.y + stage.height * 0.75);
        await touch.gesture([[sx, y0]], [[sx, y0 - 120]], steps);
        await sleep(200);
        await evaluate('document.querySelector(".m-proto-stage iframe").contentWindow.postMessage({qa:"probe"},"*")'); await sleep(150);
        const after = await evaluate(`qa.slice(${m0}).filter(d=>d&&d.source==='qa-probe').at(-1)`);
        const moved = (await frameView()).y - v.y;
        const followed = (after.scrollY - before.scrollY) * v.scale - moved;
        results.push(`${Math.round(v.scale * 100)}% in ${120 / steps} px moves: content moved ${followed.toFixed(1)} of 120 px (page ${before.scrollY}->${after.scrollY}, stage ${moved.toFixed(1)})`);
      }
      const bad = results.filter((line) => Math.abs(Number(line.match(/moved (-?[\d.]+) of/)[1]) - 120) > 6);
      assert.equal(bad.length, 0, results.join('; '));
      assert.equal(await editsShown(), false, 'no edits after the zoomed scroll');
    });
    await check('screen: one-finger scroll past the frame page end pans the zoomed stage', async () => {
      await evaluate('document.querySelector(".m-proto-stage iframe").contentWindow.postMessage({source:"kairos-canvas-host",msg:{type:"uc:scroll-to",x:0,y:5000}},"*")'); await sleep(200);
      const v0 = await frameView(); const scroll0 = await evaluate('document.querySelector(".m-proto-stage").scrollTop');
      const sx = Math.round(stage.x + stage.width * 0.5), y0 = Math.round(stage.y + stage.height * 0.3);
      await touch.gesture([[sx, y0]], [[sx, y0 - 60]], 8);
      await sleep(250);
      const v1 = await frameView(); const scroll1 = await evaluate('document.querySelector(".m-proto-stage").scrollTop');
      assert.ok(scroll1 > scroll0 + 20, `the stage scrolled with the leftover travel: scrollTop ${scroll0} -> ${scroll1}`);
      near(v1.y - v0.y, -(scroll1 - scroll0), 2, 'the frame moved up by the stage scroll');
      assert.equal(await editsShown(), false, 'no edits after the leftover pan');
      await shot('screen-4-leftover-pan');
    });
    await check('screen: anchoring holds across repeated, moving, zoom-out and off-center pinches (stage already scrolled)', async () => {
      await button('^(fit|zoom to fit|fit to screen)$'); await sleep(250);
      const rows = [];
      // [label, finger A from, finger B from, A to, B to] relative to a midpoint (mx, my) inside the stage.
      const run = async (label, mx, my, a0, b0, a1, b1, expectRatio) => {
        const v0 = await frameView();
        const anchor = toFrame(v0, mx + (a0[0] + b0[0]) / 2, my + (a0[1] + b0[1]) / 2);
        await touch.gesture([[mx + a0[0], my + a0[1]], [mx + b0[0], my + b0[1]]], [[mx + a1[0], my + a1[1]], [mx + b1[0], my + b1[1]]], 10);
        await sleep(300);
        const v1 = await frameView();
        const end = [mx + (a1[0] + b1[0]) / 2, my + (a1[1] + b1[1]) / 2];
        const err = Math.hypot(v1.x + anchor[0] * v1.scale - end[0], v1.y + anchor[1] * v1.scale - end[1]);
        // The host clamps the on-screen scale at 4x (preview-navigation limit), so the expected ratio is clamped too.
        rows.push({ label, ratio: +(v1.scale / v0.scale).toFixed(3), expectRatio: +(Math.min(v0.scale * expectRatio, 4) / v0.scale).toFixed(3), err: +err.toFixed(2), scrollLeft: await evaluate('document.querySelector(".m-proto-stage").scrollLeft'), scrollTop: await evaluate('document.querySelector(".m-proto-stage").scrollTop') });
      };
      const cx = Math.round(stage.x + stage.width / 2), cy = Math.round(stage.y + stage.height / 2);
      await run('zoom in 2x at center', cx, cy, [-40, 0], [40, 0], [-80, 0], [80, 0], 2);
      await run('second pinch 1.5x off-center (upper left)', cx - 120, cy - 80, [-30, -30], [30, 30], [-45, -45], [45, 45], 1.5);
      await run('pinch 1.5x while the midpoint moves 50,30', cx, cy, [-40, 0], [40, 0], [-60 + 50, 30], [60 + 50, 30], 1.5);
      await run('zoom out 0.5x off-center (lower right)', cx + 100, cy + 70, [-60, 0], [60, 0], [-30, 0], [30, 0], 0.5);
      for (const row of rows) console.log(`     ${JSON.stringify(row)}`);
      const bad = rows.filter((r) => r.err > 3 || Math.abs(r.ratio - r.expectRatio) > 0.08);
      assert.equal(bad.length, 0, `anchor drift or wrong ratio: ${JSON.stringify(bad)}`);
      assert.equal(await editsShown(), false, 'no edits after the pinches');
      await shot('screen-6-anchoring');
    });
    await check('screen: zoom-in limit clamps the scale; the frame point under the midpoint still stays put', async () => {
      await button('^(fit|zoom to fit|fit to screen)$'); await sleep(250);
      const cx = Math.round(stage.x + stage.width / 2), cy = Math.round(stage.y + stage.height / 2);
      let v = await frameView();
      for (let i = 0; i < 3; i++) {
        const anchor = toFrame(v, cx, cy);
        await touch.gesture([[cx - 20, cy], [cx + 20, cy]], [[cx - 120, cy], [cx + 120, cy]], 10); await sleep(300);
        const next = await frameView();
        near(next.x + anchor[0] * next.scale, cx, 3, `pinch ${i + 1}: anchor x at scale ${next.scale.toFixed(2)}`);
        near(next.y + anchor[1] * next.scale, cy, 3, `pinch ${i + 1}: anchor y`);
        v = next;
      }
      assert.ok(v.scale <= 4.01, `scale is clamped at the limit: ${v.scale}`);
      const label = await evaluate('document.querySelector("output")?.textContent');
      assert.equal(label, `${Math.round(v.scale * 100)}%`, 'the zoom label shows the clamped scale');
    });
    await check('screen: + / - zoom about the stage center', async () => {
      await button('^(fit|zoom to fit|fit to screen)$'); await sleep(250);
      const st = await evaluate('(()=>{const s=document.querySelector(".m-proto-stage");const r=s.getBoundingClientRect();return {x:r.x+s.clientLeft+s.clientWidth/2,y:r.y+s.clientTop+s.clientHeight/2}})()');
      for (const which of ['^(\\+|zoom in)$', '^(\\+|zoom in)$', '^(−|-|zoom out)$']) {
        const v0 = await frameView(); const anchor = toFrame(v0, st.x, st.y);
        await button(which); await sleep(300);
        const v1 = await frameView();
        near(v1.x + anchor[0] * v1.scale, st.x, 3, `${which}: center x stays put (scale ${v0.scale.toFixed(2)} -> ${v1.scale.toFixed(2)})`);
        near(v1.y + anchor[1] * v1.scale, st.y, 3, `${which}: center y stays put`);
      }
    });
    await check('screen: Desktop 1280 viewport (base scale < 1): pinch stays anchored at the midpoint', async () => {
      await button('^desktop'); await sleep(400);
      await button('^(fit|zoom to fit|fit to screen)$'); await sleep(300);
      const v0 = await frameView();
      assert.ok(v0.scale < 0.6, `desktop viewport is scaled down to fit: ${v0.scale}`);
      const mx = Math.round(v0.x + v0.width * 0.4), my = Math.round(v0.y + Math.min(v0.height, stage.height) * 0.4);
      const anchor = toFrame(v0, mx, my);
      await touch.gesture([[mx - 30, my - 10], [mx + 30, my + 10]], [[mx - 75, my - 25], [mx + 75, my + 25]], 10);
      await sleep(300);
      const v1 = await frameView();
      near(v1.scale / v0.scale, 2.5, 0.12, 'host scale follows the pinch ratio');
      near(v1.x + anchor[0] * v1.scale, mx, 3, 'the frame point under the midpoint stays under it (x)');
      near(v1.y + anchor[1] * v1.scale, my, 3, 'and (y)');
      assert.equal(await editsShown(), false, 'no edits after the desktop pinch');
      await shot('screen-5-desktop-pinch');
    });
    await check('screen: the 4x cap holds across viewport switches and rotation, with no edit or frame reload', async () => {
      const loads = () => evaluate('qa.filter(d=>d&&d.source==="kairos-canvas"&&d.msg.type==="uc:ready").length');
      const loads0 = await loads();
      await button('^desktop'); await sleep(300); await button('^(fit|zoom to fit|fit to screen)$'); await sleep(250);
      for (let i = 0; i < 12; i++) { await button('^(\\+|zoom in)$'); await sleep(60); }
      await sleep(250);
      const rows = [];
      const sample = async (label) => { const v = await frameView(); rows.push(`${label}: ${v.scale.toFixed(3)} (${await evaluate('document.querySelector("output")?.textContent')})`); return v.scale; };
      const caps = [await sample('desktop max')];
      await button('^phone$'); await sleep(400); caps.push(await sample('phone after desktop max'));
      for (let i = 0; i < 12; i++) { await button('^(\\+|zoom in)$'); await sleep(60); }
      await sleep(250); caps.push(await sample('phone max'));
      await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenOrientation: { type: 'portraitPrimary', angle: 0 } });
      await sleep(600); caps.push(await sample('portrait'));
      await call('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 3, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } });
      await sleep(600); caps.push(await sample('landscape again'));
      console.log(`     ${rows.join('; ')}`);
      assert.ok(caps.every((c) => c <= 4.001), `on-screen scale never exceeds 4: ${rows.join('; ')}`);
      assert.ok(caps[0] > 3.9 && caps[2] > 3.9, `+ reaches the cap in both viewports: ${rows.join('; ')}`);
      assert.equal(await loads(), loads0, 'rotation and viewport switches did not reload the frame');
      assert.equal(await editsShown(), false, 'no edits');
      await shot('screen-7-cap-after-rotation');
    });
    assert.deepEqual(browser.errors, [], 'no uncaught browser errors in the screen layer');
  } finally {
    await browser.close(); site.closeAllConnections(); site.close(); gateway.closeAllConnections(); gateway.close();
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  console.log(`canvas-mobile-navigation: root ${ROOT}`);
  if (ONLY !== 'screen') await editorLayer();
  if (ONLY !== 'editor') await screenLayer();
} catch (error) {
  failures.push({ name: 'harness', error });
  console.log(`FAIL harness\n     ${error.stack}`);
}
console.log(`\n${passes.length} passed, ${failures.length} failed`);
process.exitCode = failures.length === 0 ? 0 : 1;
