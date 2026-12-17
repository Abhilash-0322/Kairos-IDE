// Runs one heavy job under the same machine-safety rules as ci:local (plan R9):
// it waits for the 1-minute load to fall to KAIROS_CI_MAX_LOAD (default 24),
// takes the machine-wide lock that ci:local also takes, and re-checks the
// load, so a waiting job never holds the lock while idle. It runs at
// background priority. Phase 0 agents share one Mac, so floods, stress loops,
// soaks, repeat runs, and packaging builds all go through here, one at a time.
// --why says what the job is for; the Kairos Schedule shows it beside the label (KAI-246).
// Usage: pnpm run heavy [--label <text>] [--why <text>] [--no-wait] [--max-wait <minutes>] [--] <command> [args...]
// Exit codes: the command's own code; 75 when a guard refuses to start it.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { constants, setPriority } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireWhenReady, backgroundRelaunch, defaultCacheDir, HELD_BY_ENV, maxLoadFrom } from "./ci-guard.mjs";

export const REFUSED = 75;

export function parseHeavyArgs(input) {
  // `pnpm run heavy -- ...` passes its own "--" through; drop one leading copy.
  const argv = input[0] === "--" ? input.slice(1) : input;
  const options = { label: null, why: null, wait: true, maxWaitMs: 120 * 60_000 };
  let i = 0;
  for (; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--") {
      i += 1;
      break;
    }
    if (!flag.startsWith("--")) {
      break;
    }
    if (flag === "--no-wait") {
      options.wait = false;
    } else if (flag === "--label" || flag === "--why" || flag === "--max-wait") {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`${flag} needs a value`);
      }
      i += 1;
      if (flag === "--label") {
        options.label = value;
      } else if (flag === "--why") {
        options.why = value.slice(0, 300);
      } else {
        const minutes = Number(value);
        if (!Number.isFinite(minutes) || minutes < 0) {
          throw new Error(`--max-wait must be a non-negative number of minutes, got "${value}"`);
        }
        options.maxWaitMs = minutes * 60_000;
      }
    } else {
      throw new Error(`unknown flag ${flag}`);
    }
  }
  if (i >= argv.length) {
    throw new Error("usage: heavy [--label <text>] [--why <text>] [--no-wait] [--max-wait <minutes>] [--] <command> [args...]");
  }
  return { ...options, command: argv[i], args: argv.slice(i + 1) };
}

async function main() {
  const relaunch = backgroundRelaunch();
  if (relaunch) {
    const child = spawn(relaunch.command, relaunch.args, { stdio: "inherit", env: relaunch.env });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => child.kill(signal));
    }
    child.on("error", (error) => {
      console.error(`heavy: cannot start under taskpolicy -b: ${error.message}`);
      process.exit(REFUSED);
    });
    child.on("close", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
    return;
  }
  if (process.platform !== "darwin") {
    setPriority(constants.priority.PRIORITY_LOW);
  }

  let options;
  try {
    options = parseHeavyArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`heavy: ${error.message}`);
    process.exit(2);
  }
  const say = (line) => console.error(`heavy: ${line}`);
  const cacheDir = defaultCacheDir();
  mkdirSync(cacheDir, { recursive: true });
  const lockDir = join(cacheDir, "ci-local.lock");
  const label = options.label ?? [options.command, ...options.args].join(" ").slice(0, 200);
  if (options.why === null) say('tip: add --why "<reason>"; Kairos\'s Schedule shows this job with its reason');
  const polling = { wait: options.wait, maxWaitMs: options.maxWaitMs, log: say };

  let lock = null;
  let nested = false;
  try {
    const maxLoad = maxLoadFrom();
    const acquired = await acquireWhenReady({
      lockDir,
      details: { job: label, cwd: process.cwd(), ...(options.why === null ? {} : { why: options.why }) },
      maxLoad,
      ...polling,
      describeLock: (owner) => `another heavy job holds ${lockDir} (pid ${owner?.pid}, ${owner?.job ?? owner?.commit ?? "unknown"})`,
      describeLoad: (load) => `1-minute load ${load.toFixed(1)} is above ${maxLoad}`,
    });
    lock = acquired.lock;
    nested = acquired.nested === true;
    say(`lock held, load ${acquired.load.toFixed(1)} <= ${maxLoad}; running: ${label}`);
  } catch (error) {
    lock?.release();
    say(`${error.message}`);
    process.exit(REFUSED);
  }

  // Children learn which pid holds the lock, so a nested heavy command runs
  // under it instead of deadlocking (ci-guard.mjs, heldByCaller).
  const env = nested ? process.env : { ...process.env, [HELD_BY_ENV]: String(process.pid) };
  const child = spawn(options.command, options.args, { stdio: "inherit", env });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (error) => {
    lock.release(127);
    say(`cannot run ${options.command}: ${error.message}`);
    process.exit(127);
  });
  child.on("close", (code, signal) => {
    lock.release(code ?? (signal ? 1 : 0));
    process.exit(code ?? (signal ? 1 : 0));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
