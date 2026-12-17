// Fakes for the adapter's two process seams: a Runner that replays fixtures, and a `spawn` that
// plays a scripted `tailscale serve` child plus `serve status --json` reads of a shared state.
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";

export const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

export const BREW = { path: "/opt/homebrew/bin/tailscale", variant: "homebrew", env: {} };
export const APP = { path: "/Applications/Tailscale.app/Contents/MacOS/Tailscale", variant: "app", env: { TAILSCALE_BE_CLI: "1" } };

export const ok = (stdout) => ({ code: 0, stdout, stderr: "", timedOut: false });
export const exit = (code, stderr, stdout = "") => ({ code, stdout, stderr, timedOut: false });
export const TIMED_OUT = { code: null, stdout: "", stderr: "", timedOut: true };

/**
 * A Runner answering by `args.join(" ")` (or `file + " " + args` when keyed that way), recording
 * every call. A missing answer fails the test loudly instead of hanging.
 */
export function fakeRunner(answers) {
  const calls = [];
  const runner = async (file, args, opts) => {
    calls.push({ file, args, opts });
    const key = args.join(" ");
    const answer = answers[`${file} ${key}`] ?? answers[key];
    if (answer === undefined) throw new Error(`unexpected CLI call: ${file} ${key}`);
    return typeof answer === "function" ? answer({ file, args, opts }) : answer;
  };
  return { runner, calls };
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = [];
    this.closed = false;
  }
  close(code, signal = null) {
    if (this.closed) return;
    this.closed = true;
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit("close", code, signal));
  }
}

/**
 * A fake `spawn`. `state.serve` is the current `serve status --json` text. `serveChild(child, argv)`
 * scripts the `tailscale serve --https=…` child: write output, change `state.serve`, close it, and
 * set `child.onKill(signal)` to decide what a kill does (default: exit with that signal).
 */
export function fakeSpawn({ serve = "{}", serveChild = () => {}, statusFails = false } = {}) {
  const state = { serve, spawns: [], serveChildren: [] };
  const spawn = (file, args, opts) => {
    state.spawns.push({ file, args, opts });
    const child = new FakeChild();
    child.kill = (signal = "SIGTERM") => {
      child.killed.push(signal);
      if (child.onKill) child.onKill(signal);
      else child.close(null, signal);
      return true;
    };
    if (args[0] === "serve" && args[1] === "status") {
      setImmediate(() => {
        if (statusFails) {
          child.stderr.write("failed to connect to local tailscaled\n");
          child.close(1);
          return;
        }
        child.stdout.write(state.serve);
        child.close(0);
      });
      return child;
    }
    state.serveChildren.push(child);
    setImmediate(() => serveChild(child, args, state));
    return child;
  };
  return { spawn, state };
}

/** The foreground `serve status --json` our own session would produce for port and target. */
export function foregroundConfig(port, target, { funnel = false } = {}) {
  const host = `mac.example-tailnet.ts.net:${port}`;
  return JSON.stringify({
    Foreground: {
      a2f757368f46c413: {
        TCP: { [port]: { HTTPS: true } },
        Web: { [host]: { Handlers: { "/": { Proxy: target } } } },
        ...(funnel ? { AllowFunnel: { [host]: true } } : {}),
      },
    },
  });
}
