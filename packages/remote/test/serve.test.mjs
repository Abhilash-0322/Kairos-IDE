// Strategy section 6.1, readServe and startServe: Serve config parsing (TCP, Web, AllowFunnel,
// Foreground), and the foreground child's lifecycle against a scripted fake `spawn`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteError, parseServe, readServe, startServe } from "@kairos/remote";
import { BREW, exit, fakeRunner, fakeSpawn, fixture, foregroundConfig, ok } from "./helpers.mjs";

const TARGET = "http://127.0.0.1:57840";

test("empty config (recorded `{}`) and empty output have no routes", () => {
  assert.deepEqual(parseServe(fixture("serve-empty.json")), []);
  assert.deepEqual(parseServe(""), []);
});

test("recorded foreground session", () => {
  assert.deepEqual(parseServe(fixture("serve-foreground.json")), [{ httpsPort: 8443, target: TARGET, foreground: true, funnel: false }]);
});

test("another app's background routes, a path handler, and a raw TCP forward all hold ports", () => {
  assert.deepEqual(parseServe(fixture("serve-port-conflict.json")), [
    { httpsPort: 443, target: "http://127.0.0.1:3773", foreground: false, funnel: false },
    { httpsPort: 8443, target: "/Users/example/site", foreground: false, funnel: false },
    { httpsPort: 8443, target: "http://127.0.0.1:3000", foreground: false, funnel: false },
    { httpsPort: 10000, target: "tcp://127.0.0.1:5432", foreground: false, funnel: false },
  ]);
});

test("Funnel is read per config: background 443 and the foreground 8443 route", () => {
  assert.deepEqual(parseServe(fixture("serve-funnel.json")), [
    { httpsPort: 443, target: "text:hello", foreground: false, funnel: true },
    { httpsPort: 8443, target: TARGET, foreground: true, funnel: true },
  ]);
});

test("readServe runs `serve status --json`; failures map to fixed codes", async () => {
  const good = fakeRunner({ "serve status --json": ok(fixture("serve-foreground.json")) });
  assert.equal((await readServe(BREW, good.runner)).length, 1);
  assert.deepEqual(good.calls[0].args, ["serve", "status", "--json"]);
  const down = fakeRunner({ "serve status --json": exit(1, "failed to connect to local tailscaled") });
  await assert.rejects(readServe(BREW, down.runner), { code: "E_TAILSCALE_STOPPED" });
  const odd = fakeRunner({ "serve status --json": exit(1, "something else") });
  await assert.rejects(readServe(BREW, odd.runner), { code: "E_SERVE_FAILED" });
});

/** A serve child that publishes its route after a short delay and clears it when killed. */
const publishes = (child, args, state) => {
  const port = Number(args[1].slice("--https=".length));
  child.stdout.write(`Available within your tailnet:\n\nhttps://mac.example-tailnet.ts.net:${port}/\n|-- proxy ${args[2]}\n\nPress Ctrl+C to exit.\n`);
  setTimeout(() => {
    state.serve = foregroundConfig(port, args[2]);
  }, 20);
  child.onKill = (signal) => {
    state.serve = "{}";
    child.close(null, signal);
  };
};

test("startServe spawns foreground `serve --https=<port> <target>` (no --bg) and resolves once the route is listed", async () => {
  const { spawn, state } = fakeSpawn({ serveChild: publishes });
  const session = await startServe(BREW, { httpsPort: 8443, target: TARGET, spawn });
  assert.equal(session.httpsPort, 8443);
  assert.equal(session.target, TARGET);
  const serveSpawn = state.spawns.find((s) => s.args[0] === "serve" && s.args[1] !== "status");
  assert.deepEqual(serveSpawn.args, ["serve", "--https=8443", TARGET]);
  assert.ok(!state.spawns.some((s) => s.args.includes("--bg") || s.args.includes("reset")));

  let exitReason = null;
  session.onExit((reason) => {
    exitReason = reason;
  });
  await session.stop();
  assert.deepEqual(state.serveChildren[0].killed, ["SIGTERM"]);
  assert.equal(state.serve, "{}");
  assert.equal(exitReason, null, "an intentional stop is not an unexpected exit");
});

test("the app variant's env reaches the serve child", async () => {
  const { spawn, state } = fakeSpawn({ serveChild: publishes });
  const app = { path: "/Applications/Tailscale.app/Contents/MacOS/Tailscale", variant: "app", env: { TAILSCALE_BE_CLI: "1" } };
  const session = await startServe(app, { httpsPort: 8443, target: TARGET, spawn });
  assert.equal(state.spawns.every((s) => s.opts.env.TAILSCALE_BE_CLI === "1"), true);
  await session.stop();
});

test("a port already in serve status fails with E_PORT_IN_USE before anything is spawned", async () => {
  const { spawn, state } = fakeSpawn({ serve: fixture("serve-port-conflict.json") });
  await assert.rejects(startServe(BREW, { httpsPort: 8443, target: TARGET, spawn }), { code: "E_PORT_IN_USE" });
  await assert.rejects(startServe(BREW, { httpsPort: 10000, target: TARGET, spawn }), { code: "E_PORT_IN_USE" });
  assert.equal(state.serveChildren.length, 0);
});

test("`listener already exists` output (a race with another app) is E_PORT_IN_USE", async () => {
  const { spawn } = fakeSpawn({
    serveChild: (child) => {
      child.stderr.write("error: foreground listener already exists for port 8443\n");
      child.close(1);
    },
  });
  await assert.rejects(startServe(BREW, { httpsPort: 8443, target: TARGET, spawn }), { code: "E_PORT_IN_USE" });
});

test("HTTPS-off output while the CLI waits is E_HTTPS_OFF and kills the child", async () => {
  const { spawn, state } = fakeSpawn({
    serveChild: (child) => {
      child.stdout.write("Serve is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=nExample1CNTRL\n");
    },
  });
  await assert.rejects(startServe(BREW, { httpsPort: 8443, target: TARGET, spawn, readyTimeoutMs: 2000 }), (error) => {
    assert.equal(error.code, "E_HTTPS_OFF");
    return true;
  });
  assert.deepEqual(state.serveChildren[0].killed, ["SIGTERM"]);
});

test("exit 0 without publishing is E_HTTPS_OFF; a non-zero exit is E_SERVE_FAILED", async () => {
  const zero = fakeSpawn({ serveChild: (child) => child.close(0) });
  await assert.rejects(startServe(BREW, { httpsPort: 8443, target: TARGET, spawn: zero.spawn }), { code: "E_HTTPS_OFF" });
  const one = fakeSpawn({
    serveChild: (child) => {
      child.stderr.write("error: something unexpected\n");
      child.close(1);
    },
  });
  await assert.rejects(startServe(BREW, { httpsPort: 8443, target: TARGET, spawn: one.spawn }), { code: "E_SERVE_FAILED" });
});

test("a hang with no route is E_SERVE_TIMEOUT; a child ignoring SIGTERM gets SIGKILL", { timeout: 20_000 }, async () => {
  const { spawn, state } = fakeSpawn({
    serveChild: (child) => {
      child.onKill = (signal) => {
        if (signal === "SIGKILL") child.close(null, signal);
      };
    },
  });
  const started = Date.now();
  await assert.rejects(startServe(BREW, { httpsPort: 8443, target: TARGET, spawn, readyTimeoutMs: 300 }), { code: "E_SERVE_TIMEOUT" });
  assert.ok(Date.now() - started >= 300);
  assert.deepEqual(state.serveChildren[0].killed, ["SIGTERM", "SIGKILL"]);
});

test("Funnel on our own route is E_FUNNEL_ON", async () => {
  const { spawn } = fakeSpawn({
    serveChild: (child, args, state) => {
      state.serve = foregroundConfig(8443, TARGET, { funnel: true });
      child.onKill = (signal) => {
        state.serve = "{}";
        child.close(null, signal);
      };
    },
  });
  await assert.rejects(startServe(BREW, { httpsPort: 8443, target: TARGET, spawn }), { code: "E_FUNNEL_ON" });
});

test("a spawn error is E_TAILSCALE_MISSING", async () => {
  const { spawn } = fakeSpawn({ serveChild: (child) => child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })) });
  await assert.rejects(startServe(BREW, { httpsPort: 8443, target: TARGET, spawn }), { code: "E_TAILSCALE_MISSING" });
});

test("an unexpected exit after ready fires onExit, also for a listener added later", async () => {
  const { spawn, state } = fakeSpawn({ serveChild: publishes });
  const session = await startServe(BREW, { httpsPort: 8443, target: TARGET, spawn });
  const first = new Promise((resolve) => session.onExit(resolve));
  // tailscaled restarted: the child loses its IPN bus watcher and exits.
  state.serve = "{}";
  state.serveChildren[0].stderr.write("error: watch IPN bus: EOF\n");
  state.serveChildren[0].close(1);
  assert.match(await first, /exited \(code 1\).*watch IPN bus/s);
  const late = await new Promise((resolve) => session.onExit(resolve));
  assert.match(late, /code 1/);
  await session.stop();
});

test("stop() fails loudly if the route is still listed after the child exited", async () => {
  const { spawn, state } = fakeSpawn({
    serveChild: (child, args) => {
      state.serve = foregroundConfig(8443, args[2]);
      child.onKill = (signal) => child.close(null, signal);
    },
  });
  const session = await startServe(BREW, { httpsPort: 8443, target: TARGET, spawn });
  await assert.rejects(session.stop(), (error) => error instanceof RemoteError && error.code === "E_SERVE_FAILED");
});

test("non-loopback targets and bad ports are refused before anything runs", async () => {
  const { spawn, state } = fakeSpawn();
  await assert.rejects(startServe(BREW, { httpsPort: 8443, target: "http://0.0.0.0:5000", spawn }), { code: "E_SERVE_FAILED" });
  await assert.rejects(startServe(BREW, { httpsPort: 8443, target: "http://192.168.1.5:5000", spawn }), { code: "E_SERVE_FAILED" });
  await assert.rejects(startServe(BREW, { httpsPort: 70000, target: TARGET, spawn }), { code: "E_SERVE_FAILED" });
  assert.equal(state.spawns.length, 0);
});
