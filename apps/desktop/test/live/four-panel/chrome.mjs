// Headless Google Chrome over its DevTools protocol, for the four-panel move
// test (KAI-119). The same approach as demo/screenshot.mjs: Node and Chrome
// only, no driver package. WebGL runs on SwiftShader, so the WebGL renderer
// path is exercised without a GPU.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CHROME = process.env.KAIROS_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const chromeAvailable = () => existsSync(CHROME);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export async function startChrome({ width, height }) {
  if (!chromeAvailable()) throw new Error(`Google Chrome is not at ${CHROME}; set KAIROS_CHROME`);
  const profile = mkdtempSync(join(tmpdir(), "kai119-four-panel-chrome-"));
  const child = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--hide-scrollbars",
    "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
    `--window-size=${width},${height}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const stop = async () => {
    if (child.exitCode === null) {
      const gone = new Promise((done) => child.once("exit", done));
      child.kill("SIGTERM");
      await Promise.race([gone, sleep(3_000).then(() => child.kill("SIGKILL"))]);
    }
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  try {
    const url = await new Promise((done, fail) => {
      let log = "";
      const timer = setTimeout(() => fail(new Error(`Chrome gave no DevTools address in 20 s:\n${log}`)), 20_000);
      child.stderr.on("data", (chunk) => {
        log += chunk;
        const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
        if (found) { clearTimeout(timer); done(found[1]); }
      });
      child.once("exit", (code) => { clearTimeout(timer); fail(new Error(`Chrome exited ${code}:\n${log}`)); });
    });
    const socket = new WebSocket(url);
    await new Promise((done, fail) => { socket.onopen = done; socket.onerror = () => fail(new Error("cannot reach Chrome DevTools")); });
    let id = 0;
    const waiting = new Map();
    const listeners = new Map();
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id !== undefined) {
        const call = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) call?.fail(new Error(`${call.method}: ${message.error.message}`));
        else call?.done(message.result);
      } else listeners.get(message.sessionId)?.(message);
    };
    const send = (method, params = {}, sessionId) => new Promise((done, fail) => {
      const request = ++id;
      const timer = setTimeout(() => { waiting.delete(request); fail(new Error(`${method}: no reply in 30 s`)); }, 30_000);
      waiting.set(request, { method, done: (value) => { clearTimeout(timer); done(value); }, fail: (error) => { clearTimeout(timer); fail(error); } });
      socket.send(JSON.stringify({ id: request, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

    /** A fresh browser context and page; evaluate() returns JSON values and throws page exceptions. */
    const openPage = async () => {
      const { browserContextId } = await send("Target.createBrowserContext");
      const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      const page = (method, params) => send(method, params, sessionId);
      const exceptions = [];
      const errors = [];
      listeners.set(sessionId, ({ method, params }) => {
        if (method === "Runtime.exceptionThrown") exceptions.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
        else if (method === "Runtime.consoleAPICalled" && params.type === "error") errors.push(params.args.map((a) => a.value ?? a.description ?? a.type).join(" ").slice(0, 600));
      });
      await page("Runtime.enable");
      await page("Page.enable");
      const evaluate = async (expression) => {
        const { result, exceptionDetails } = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      };
      return {
        page, evaluate, exceptions, errors,
        close: async () => { listeners.delete(sessionId); await send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}); },
      };
    };
    return { send, openPage, close: async () => { socket.close(); await stop(); } };
  } catch (error) {
    await stop();
    throw error;
  }
}
