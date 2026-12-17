// Real-browser regression for the shared in-page prototype editor, no extra dependency.
// node scripts/qa/canvas-editor.mjs [--source <editor.js>] [--screenshot <file.png>]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';

const option = (name) => { const index = process.argv.indexOf(name); return index < 0 ? null : process.argv[index + 1]; };
const source = readFileSync(option('--source') ?? new URL('../../packages/domain/src/canvas-editor.js', import.meta.url), 'utf8');
const fixture = `<!doctype html><style>body{margin:0;min-height:750px;font:16px sans-serif} .card{position:absolute;width:100px;height:80px;background:#bdd9ff} #a{left:60px;top:70px} #b{left:210px;top:70px} #partial{left:330px;top:70px} #a span{display:block;padding:10px} #nested{position:absolute;left:80px;top:310px;transform:scale(1.5) rotate(20deg);transform-origin:0 0} #nested div{width:100px;height:60px;background:pink} #flex{display:flex;position:absolute;left:400px;top:300px;gap:10px} #flex div{width:70px;height:60px;background:#cfc} #inline{position:absolute;left:600px;top:450px}</style><div id="a" class="card"><span id="child">Card A</span></div><div id="b" class="card">Card B</div><div id="partial" class="card">Partial</div><div id="nested"><div id="nestedChild">Transformed parent</div></div><div id="flex"><div id="f1">Flex 1</div><div id="f2">Flex 2</div></div><p id="inline">An <span id="word">inline</span> word</p>`;
const shellJS = readFileSync(new URL('../../services/kairosd/src/canvas/browser-shell/shell.js', import.meta.url), 'utf8');
const shellCSS = readFileSync(new URL('../../services/kairosd/src/canvas/browser-shell/shell.css', import.meta.url), 'utf8');
const mockSession = { title: 'Prototype tools sanity', file: '/fixture.html', viewport: 'desktop', status: 'open', revision: 1, draft_revision: 0, presence: 'listening', agent_name: 'QA', chat: [] };
const server = createServer((req, res) => {
  if (req.url === '/shell.js' || req.url === '/editor.js') { res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); res.end(req.url === '/shell.js' ? shellJS : source); return; }
  if (req.url === '/shell.css') { res.setHeader('Content-Type', 'text/css; charset=utf-8'); res.end(shellCSS); return; }
  if (req.url.startsWith('/browser/api/')) {
    const op = req.url.split('/').pop();
    if (op === 'watch') return; // A parked watch, as the daemon serves it.
    const body = { get: { session: mockSession }, read: { sha256: 'ab'.repeat(32) }, 'draft.get': { draft: null },
      'draft.put': { draft: { revision: Date.now() } }, frame: { path: '/frame' } }[op];
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, body })); return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (req.url === '/browser/') res.end('<!doctype html><link rel="stylesheet" href="/shell.css"><script src="/shell.js" defer></script>');
  else if (req.url === '/frame') res.end(fixture + '<script>window.__kairosCanvasTransport="postMessage";window.__kairosCanvasToParent=m=>parent.postMessage(m,"*");</script><script src="/editor.js"></script>');
  else res.end(fixture);
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const profile = mkdtempSync(join(tmpdir(), 'kai144-browser-'));
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--no-first-run', '--disable-extensions', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
const endpoint = await new Promise((resolve, reject) => {
  chrome.stderr.on('data', (data) => { stderr += data; const m = stderr.match(/DevTools listening on ws:\/\/127.0.0.1:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
  chrome.on('error', reject); chrome.on('exit', () => reject(new Error(stderr)));
});
let socket;
try {
  const pages = await (await fetch(`${endpoint}/json/list`)).json();
  socket = new WebSocket(pages.find((p) => p.type === 'page').webSocketDebuggerUrl); await once(socket, 'open');
  let id = 0; const waiting = new Map(); const errors = [];
  socket.addEventListener('message', (e) => { const msg = JSON.parse(e.data); if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text + ': ' + (msg.params.exceptionDetails.exception?.description ?? '')); if (!msg.id) return; const done = waiting.get(msg.id); waiting.delete(msg.id); if (msg.error) done.reject(new Error(JSON.stringify(msg.error))); else done.resolve(msg.result); });
  const call = (method, params = {}) => new Promise((resolve, reject) => { const seq = ++id; waiting.set(seq, { resolve, reject }); socket.send(JSON.stringify({ id: seq, method, params })); });
  const evaluate = async (expression) => { const out = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (out.exceptionDetails) throw new Error(JSON.stringify(out.exceptionDetails)); return out.result.value; };
  await call('Runtime.enable'); await call('Page.enable');
  await call('Emulation.setDeviceMetricsOverride', { width: 1000, height: 750, deviceScaleFactor: 1, mobile: false });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const load = async () => {
    await call('Page.navigate', { url });
    for (let n = 0; n < 100; n++) { if (await evaluate('document.readyState === "complete" && !!document.querySelector("#a")')) break; await new Promise((resolve) => setTimeout(resolve, 20)); }
    await evaluate('window.messages=[];window.fetch=async(_url,options)=>{messages.push(JSON.parse(options.body));return new Response("")};');
    await evaluate(source);
  };
  const command = (msg) => evaluate(`window.__eccUiCanvasHandle(${JSON.stringify(msg)})`);
  const selection = () => evaluate('messages.filter(m=>m.type==="uc:selection").at(-1)?.selection');
  const box = (selector) => evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()`);
  const move = (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
  const down = (x, y) => call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  const up = (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  const drag = async (x0, y0, x1, y1) => { await down(x0, y0); await move((x0 + x1) / 2, (y0 + y1) / 2); await move(x1, y1); await up(x1, y1); };
  const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1.1, `${message}: ${actual} vs ${expected}`);
  const exported = () => evaluate('window.__eccUiCanvasExport()');
  await load();
  // Selecting then moving must change the actual component before release.
  await down(120, 130); await up(120, 130); assert.equal((await selection()).selector, '#a');
  await down(120, 130); await move(150, 155); near((await box('#a')).x, 90, 'actual component moves while held'); await up(150, 155);
  let output = await exported(); assert.equal(output.edits.at(-1).kind, 'transform'); assert.equal(output.edits.at(-1).action, 'move');
  await command({ type: 'uc:undo' }); near((await box('#a')).x, 60, 'undo movement');
  await command({ type: 'uc:redo' }); near((await box('#a')).x, 90, 'redo movement');
  await command({ type: 'uc:reset' });
  console.log('PASS click-select, live component drag, release, undo/redo/reset');
  // Starting unselected makes a marquee; a child contained in its selected parent is omitted.
  await command({ type: 'uc:deselect' });
  await drag(40, 50, 360, 170);
  let picked = await selection(); assert.equal(picked.count, 2); assert.deepEqual(picked.members.map((m) => m.selector), ['#a', '#b']);
  await command({ type: 'uc:deselect' }); await drag(360, 170, 40, 50); assert.equal((await selection()).count, 2);
  await command({ type: 'uc:group' }); assert.equal((await selection()).grouped, true);
  const beforeGroup = await box('#a'); await drag(120, 130, 140, 160); near((await box('#a')).x, beforeGroup.x + 20, 'group a moves'); near((await box('#b')).x, 230, 'group b moves');
  await command({ type: 'uc:undo' });
  await command({ type: 'uc:transform', scale: 1.5 }); near((await box('#a')).width, 150, 'group scales component'); near((await box('#b')).x - (await box('#a')).x, 225, 'group scales spacing');
  await command({ type: 'uc:undo' }); await command({ type: 'uc:transform', rotate: 90 }); near((await box('#a')).width, 80, 'group rotates');
  await command({ type: 'uc:undo' });
  await command({ type: 'uc:style', property: 'color', value: '#123456' });
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#a")).color'), 'rgb(18, 52, 86)');
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#b")).color'), 'rgb(18, 52, 86)');
  await command({ type: 'uc:undo' }); assert.notEqual(await evaluate('getComputedStyle(document.querySelector("#a")).color'), 'rgb(18, 52, 86)'); assert.notEqual(await evaluate('getComputedStyle(document.querySelector("#b")).color'), 'rgb(18, 52, 86)');
  await command({ type: 'uc:redo' });
  await command({ type: 'uc:style', property: 'font-size', value: '24px' });
  output = await exported(); assert.match(output.html, /data-kairos-canvas-group/); assert.ok(!output.html.includes('data-ecc-ui-canvas='));
  const draft = output.edits;
  await load(); await command({ type: 'uc:restore', edits: draft });
  assert.deepEqual((await exported()).edits, draft); assert.ok(!(await exported()).edits.some((e) => e.stale));
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#b")).fontSize'), '24px');
  await down(120, 130); await up(120, 130); assert.equal((await selection()).count, 2);
  await command({ type: 'uc:ungroup' }); assert.equal((await selection()).grouped, false);
  await command({ type: 'uc:undo' }); assert.equal((await selection()).grouped, true);
  await command({ type: 'uc:remove' }); assert.equal(await evaluate('!!document.querySelector("#a") || !!document.querySelector("#b")'), false);
  await command({ type: 'uc:undo' }); assert.equal(await evaluate('!!document.querySelector("#a") && !!document.querySelector("#b")'), true);
  await command({ type: 'uc:deselect' }); await down(90, 90); await up(90, 90); assert.equal((await selection()).count, 2, 'first child click selects its whole group');
  await down(90, 90); await up(90, 90); assert.equal((await selection()).selector, '#child', 'second child click drills into the group');
  await command({ type: 'uc:select', selector: '#child' }); assert.equal((await selection()).selector, '#child', 'explicit targeting selects exact child');
  await command({ type: 'uc:deselect' }); await drag(40, 50, 360, 170);
  const styleBefore = (await exported()).edits.length;
  for (let n = 0; n < 5; n++) await command({ type: 'uc:style', property: 'color', value: `rgb(${n}, 20, 30)` });
  assert.equal((await exported()).edits.length, styleBefore + 2, 'color changes coalesce across the selection');
  await command({ type: 'uc:select', selector: '#a' });
  const nudgeBefore = (await exported()).edits.length;
  for (let n = 0; n < 10; n++) await evaluate('document.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true}))');
  assert.equal((await exported()).edits.length, nudgeBefore + 1, 'keyboard nudges coalesce');
  console.log('PASS containment both directions, partial exclusion, groups, scale/rotate, multi-style, atomic undo/remove, export, draft replay');
  await load();
  await evaluate('document.body.style.minHeight="0"');
  assert.equal(await evaluate('document.body.getBoundingClientRect().height'), 0);
  await drag(40, 170, 360, 50); assert.equal((await selection()).count, 2, 'blank html outside zero-height body starts a marquee');
  await load(); await command({ type: 'uc:select', selector: '#nestedChild' });
  let original = await box('#nestedChild'); let x = original.x + original.width / 2, y = original.y + original.height / 2;
  await drag(x, y, x + 40, y + 25); near((await box('#nestedChild')).x - original.x, 40, 'transformed parent x'); near((await box('#nestedChild')).y - original.y, 25, 'transformed parent y');
  await command({ type: 'uc:undo' }); original = await box('#nestedChild');
  await command({ type: 'uc:transform', rotate: 30 }); output = await exported(); const nestedBox = await box('#nestedChild');
  await load(); await command({ type: 'uc:restore', edits: output.edits }); near((await box('#nestedChild')).width, nestedBox.width, 'nested replay width');
  await command({ type: 'uc:select', selector: '#f1' }); original = await box('#f1'); const sibling = await box('#f2');
  await drag(original.x + 30, original.y + 30, original.x + 60, original.y + 50); near((await box('#f2')).x, sibling.x, 'flex sibling unchanged');
  await command({ type: 'uc:undo' });
  await command({ type: 'uc:select', selector: '#word' }); original = await box('#word');
  await drag(original.x + 15, original.y + 8, original.x + 35, original.y + 18); near((await box('#word')).x, original.x + 20, 'inline moves');
  await command({ type: 'uc:undo' });
  console.log('PASS nested scale/rotation, flex component movement, inline component movement');
  // Resize handle uses the active gesture through release, then cancel restores it.
  await command({ type: 'uc:select', selector: '#a' }); await drag(160, 150, 190, 170); near((await box('#a')).width, 130, 'handle resize');
  await command({ type: 'uc:undo' });
  await down(120, 130); await move(145, 155); await evaluate('document.dispatchEvent(new PointerEvent("pointercancel",{bubbles:true}))'); near((await box('#a')).x, 60, 'cancel rolls back'); await up(145, 155);
  assert.deepEqual(errors, [], 'no uncaught browser errors');
  console.log('PASS resize handles and pointer cancellation; no uncaught browser errors');
  // Real touch input: the phone opts in without changing desktop gestures.
  await load();
  await command({ type: 'uc:set-view-navigation', enabled: true, scale: 1 });
  await call('Emulation.setTouchEmulationEnabled', { enabled: true });
  const touch = async (type, points) => {
    await call('Input.dispatchTouchEvent', { type, touchPoints: points.map(([id, x, y]) => ({ id, x, y })) });
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  };
  await command({ type: 'uc:select', selector: '#a' });
  await touch('touchStart', [[1, 110, 120]]);
  await touch('touchMove', [[1, 140, 140]]);
  near((await box('#a')).x, 90, 'touch moves selected component');
  await touch('touchStart', [[1, 140, 140], [2, 240, 140]]);
  near((await box('#a')).x, 60, 'second finger rolls back the uncommitted move');
  await touch('touchMove', [[1, 115, 140], [2, 265, 140]]);
  near(await evaluate('messages.filter(m=>m.type==="uc:view-gesture"&&m.phase==="move").at(-1).scale'), 1.5, 'pinch ratio');
  await touch('touchEnd', [[1, 115, 140]]);
  await touch('touchMove', [[1, 160, 180]]);
  await touch('touchEnd', []);
  assert.equal((await exported()).edits.length, 0, 'pinch and its remaining finger never edit components');
  await command({ type: 'uc:deselect' });
  await evaluate('document.body.style.minHeight="1800px"');
  await touch('touchStart', [[1, 800, 500]]);
  await touch('touchMove', [[1, 800, 400]]);
  await touch('touchEnd', []);
  near(await evaluate('window.scrollY'), 100, 'unselected swipe scrolls the document');
  assert.equal((await exported()).edits.length, 0);
  await evaluate('window.scrollTo(0,0);document.body.insertAdjacentHTML("beforeend",\'<div id="scroller" style="position:absolute;top:480px;left:50px;width:200px;height:200px;overflow:auto"><div style="height:900px">Nested scroll</div></div>\')');
  await touch('touchStart', [[1, 100, 650]]);
  await touch('touchMove', [[1, 100, 550]]);
  await touch('touchEnd', []);
  near(await evaluate('document.querySelector("#scroller").scrollTop'), 100, 'swipe honors nested scrolling');
  near(await evaluate('window.scrollY'), 0, 'nested scrolling leaves document in place');
  await evaluate('window.scrollTo(0,10000)');
  await touch('touchStart', [[1, 800, 500]]);
  await touch('touchMove', [[1, 800, 400]]);
  await touch('touchEnd', []);
  assert.ok(await evaluate('messages.some(m=>m.type==="uc:view-pan"&&m.dy>90)'), 'scroll at the document edge pans the outer stage');
  await command({ type: 'uc:set-mode', mode: 'interact' });
  await evaluate('window.scrollTo(0,0)');
  await touch('touchStart', [[1, 800, 500]]);
  await touch('touchMove', [[1, 800, 400]]);
  await touch('touchEnd', []);
  near(await evaluate('window.scrollY'), 100, 'interact mode also scrolls');
  assert.equal((await exported()).edits.length, 0);
  assert.doesNotMatch((await exported()).html, /uc:view-gesture|touch-action: none/, 'view navigation stays out of exported HTML');
  await call('Emulation.setTouchEmulationEnabled', { enabled: false });
  console.log('PASS phone touch: selected drag, pinch rollback, remaining-finger suppression, document/nested scroll, outer pan, interact, clean export');
  // Exercise the real browser shell and its opaque-origin frame, including host controls.
  await call('Page.addScriptToEvaluateOnNewDocument', { source: 'window.qaMessages=[];window.addEventListener("message",e=>qaMessages.push(e.data))' });
  await call('Page.navigate', { url: url + 'browser/' });
  const until = async (expression) => {
    for (let n = 0; n < 100; n++) { if (await evaluate(expression)) return; await new Promise((resolve) => setTimeout(resolve, 20)); }
    console.error(await evaluate('JSON.stringify({messages:qaMessages.slice(-8),frame:document.querySelector("iframe")?.getBoundingClientRect().toJSON(),title:document.querySelector(".inspector strong")?.textContent})'));
    throw new Error('condition not met: ' + expression);
  };
  await until('qaMessages.some(data=>data?.msg?.type==="uc:ready")');
  await until('document.querySelector("iframe").getBoundingClientRect().width === document.querySelector(".stage").clientWidth');
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const frameBox = await box('iframe');
  await drag(frameBox.x + 40, frameBox.y + 50, frameBox.x + 360, frameBox.y + 170);
  await until('document.querySelector(".inspector strong").textContent === "2 components"');
  await evaluate('[...document.querySelectorAll("button")].find(b=>b.textContent==="Group").click()');
  await until('![...document.querySelectorAll("button")].find(b=>b.textContent==="Ungroup").disabled');
  const field = (label, value) => evaluate(`(()=>{const input=document.querySelector('input[aria-label="${label}"]');input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await field('Font size', '30'); await until(`document.querySelector('input[aria-label="Font size"]').value === "30"`);
  await field('Text color', '#ef1234'); await until(`document.querySelector('input[aria-label="Text color"]').value === "#ef1234"`);
  await field('Scale %', '120'); await until(`Number(document.querySelector('input[aria-label="Width"]').value) === 300`);
  await field('Rotate °', '90'); await until(`Number(document.querySelector('input[aria-label="Width"]').value) === 96`);
  assert.deepEqual(errors, [], 'shell and opaque frame have no uncaught errors');
  console.log('PASS browser shell: opaque frame, actual Group/Scale/Rotate/color/font-size controls');
  if (option('--screenshot')) { const shot = await call('Page.captureScreenshot', { format: 'png' }); writeFileSync(option('--screenshot'), Buffer.from(shot.data, 'base64')); }
} catch (error) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    console.error('Browser failure:', error.message);
  }
  throw error;
} finally {
  socket?.close(); chrome.kill(); server.closeAllConnections(); server.close();
  await once(chrome, 'exit').catch(() => {}); rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
