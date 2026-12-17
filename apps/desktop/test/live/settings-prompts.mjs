// KAI-142 sanity: the real Settings UI against the isolated in-memory daemon, in Chrome.
// node apps/desktop/test/live/settings-prompts.mjs [screenshot.png]
import { BUILT_IN_PROMPTS } from "@kairos/domain/builtin-prompts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { startChrome } from "./four-panel/chrome.mjs";

const server = await createServer({
  configFile: fileURLToPath(new URL("./demo/vite.demo.config.mjs", import.meta.url)),
  server: { port: 0, strictPort: false, hmr: false }, logLevel: "warn",
});
let chrome;
try {
  await server.listen();
  chrome = await startChrome({ width: 1440, height: 1000 });
  const tab = await chrome.openPage();
  await tab.page("Page.addScriptToEvaluateOnNewDocument", { source: 'localStorage.setItem("kairos.walkthrough.completedAt", new Date().toISOString());' });
  await tab.page("Page.navigate", { url: `${server.resolvedUrls.local[0]}test/live/demo/index.html?live=0` });
  const until = async (expression) => {
    const deadline = Date.now() + 30_000;
    while (!await tab.evaluate(expression)) {
      assert.ok(Date.now() < deadline, `Timed out: ${expression}`);
      await new Promise((done) => setTimeout(done, 100));
    }
  };
  await until('!!document.querySelector("button[aria-label=Settings]")');
  await tab.evaluate('document.querySelector("button[aria-label=Settings]").click()');
  await until('!!document.getElementById("settings-tab-harness")');
  await tab.evaluate('document.getElementById("settings-tab-harness").click()');
  await until('!!document.querySelector("section[aria-label=\\"Built-in agent prompts\\"]")');
  const section = 'document.querySelector("section[aria-label=\\"Built-in agent prompts\\"]")';
  assert.equal(await tab.evaluate(`${section}.querySelectorAll("button[aria-expanded]").length`), BUILT_IN_PROMPTS.length);
  const open = async (label) => {
    await tab.evaluate(`document.querySelector('button[aria-label=${JSON.stringify(label)}]').click()`);
    await until(`${section}.querySelectorAll('[role=region]').length === 1`);
  };
  await open("Open task placement prompt");
  assert.ok(await tab.evaluate(`${section}.innerText.includes('You place a newly launched coding agent')`));
  assert.ok(await tab.evaluate(`${section}.innerText.includes('{{USER_PROMPT}}')`));
  assert.ok(await tab.evaluate(`${section}.querySelector('[role=region]').innerText.includes('>>>')`));
  await open("Open concept recorder prompt");
  assert.ok(await tab.evaluate(`${section}.innerText.includes('no concept-generation model call')`));
  await tab.evaluate(`${section}.querySelector('summary').click()`);
  assert.ok(await tab.evaluate(`${section}.innerText.includes('Extract, never process.')`));
  await open("Open document editor prompt");
  assert.ok(await tab.evaluate(`${section}.querySelector('[role=region]').innerText.includes('Not available in Kairos')`));
  // KAI-255: the optional report format reads here, and its switch starts off.
  await open("Open structured output format");
  assert.ok(await tab.evaluate(`${section}.querySelector('[role=region]').innerText.includes('Stage badge')`));
  assert.equal(await tab.evaluate('document.querySelector("input[aria-label=\\"Structured output\\"]").checked'), false);
  await open("Open module design generator prompt");
  await tab.evaluate(`${section}.querySelector('summary').click()`);
  assert.ok(await tab.evaluate(`${section}.querySelector('[role=region]').innerText.includes('kairos development')`));
  assert.equal(await tab.evaluate(`${section}.querySelectorAll('textarea,input,[contenteditable=true]').length`), 0);
  await tab.evaluate(`${section}.querySelector('[aria-expanded=true]').click()`);
  assert.equal(await tab.evaluate(`${section}.querySelectorAll('[role=region]').length`), 0);
  await open("Open task placement prompt");
  await tab.evaluate(`${section}.scrollIntoView()`);
  if (process.argv[2]) {
    const shot = await tab.page("Page.captureScreenshot", { format: "png" });
    writeFileSync(process.argv[2], Buffer.from(shot.data, "base64"));
  }
  assert.deepEqual(tab.exceptions, []);
  assert.deepEqual(tab.errors, []);
  console.log(`PASS: ${BUILT_IN_PROMPTS.length} entries; open, switch, close, placeholders, unavailable mapping, full Kairos guideline, read-only reader; no browser errors.`);
} finally {
  await chrome?.close();
  await server.close();
}
