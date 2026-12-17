// Runs one KAI-082 check in the Tauri 2 / WKWebView harness and prints its
// JSON lines; the WKWebView twin of the removed Electron runner
// (conformance/terminal/electron/run.mjs, KAI-084; in git history).
//
// Usage: node conformance/terminal/tauri/run.mjs <what> [--out file.json]
//          [--page index|open] [--renderer dom|webgl] [--freeze | --no-freeze] [--visible] [--no-build | --build-only] [--watchdog <s>]
//   <what>: a KAI-007 job (parity, mouse, sync, replies, mutation, tracked,
//           bench, all) or a comma list of them, or webgl, or drill.
//   --page index (default) loads the product CSP from
//           apps/desktop/src-tauri/tauri.conf.json; open loads no CSP, to tell
//           an engine difference from a CSP block.
//   --csp-config <tauri.conf.json> takes index.html's CSP from that file instead
//           of apps/desktop/src-tauri/tauri.conf.json (needs a build).
//   --fixtures a.json,b.json limits the corpus index the jobs see (parity in chunks).
//   --prefocus gives each terminal focus as it opens (diagnostic for mismatch M1).
//   --throttle keeps WebKit's default background policy for a hidden window
//           (default: throttling disabled, like Electron's backgroundThrottling: false).
//   --unstable builds the harness with tauri/unstable, as the desktop's default
//           `preview` feature does since M19 (KAI-116), so the jobs run on the
//           same child-view main webview the product uses.
//   --freeze / --no-freeze run or skip Object.freeze(Object.prototype), which
//           the product's app.security.freezePrototype runs before page
//           scripts. Default: that setting in the CSP config file (the product
//           tauri.conf.json unless --csp-config names another).
// Heavy: run it through `pnpm run heavy -- --label "KAI-082 wk <what>" -- ...`.
// It rebuilds the page bundle with Vite and the harness binary with Cargo
// (Tauri embeds the bundle at compile time), in the shared desktop target dir.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
export const JOBS = ["mutation", "tracked", "mouse", "sync", "replies", "parity"];
export const PINS = { tauri: "2.12.7", wry: "0.57.3", xterm: "@xterm/xterm@6.0.0", webgl: "@xterm/addon-webgl@0.19.0" };

export function parseArgs(argv) {
  const what = argv[0] ?? "all";
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at === -1 ? null : argv[at + 1];
  };
  const page = value("--page") ?? "index";
  if (!["index", "open"].includes(page)) throw new Error(`--page must be index or open, not ${page}`);
  const renderer = value("--renderer") ?? "dom";
  if (!["dom", "webgl"].includes(renderer)) throw new Error(`--renderer must be dom or webgl, not ${renderer}`);
  const mode = what === "webgl" || what === "drill" ? what : "jobs";
  if (mode === "jobs") for (const job of what.split(",")) if (![...JOBS, "bench", "all"].includes(job)) throw new Error(`unknown job ${job}`);
  return {
    what,
    mode,
    page,
    renderer,
    // null: follow app.security.freezePrototype in the config (resolved in main()).
    freeze: argv.includes("--freeze") ? true : argv.includes("--no-freeze") ? false : null,
    cspConfig: value("--csp-config"),
    throttle: argv.includes("--throttle"),
    unstable: argv.includes("--unstable"),
    prefocus: argv.includes("--prefocus"),
    fixtures: value("--fixtures")?.split(",") ?? null,
    out: value("--out"),
    build: !argv.includes("--no-build"),
    run: !argv.includes("--build-only"),
    // WebGL needs a drawn window and the drill needs a person; jobs run hidden.
    visible: argv.includes("--visible") || mode !== "jobs" || renderer === "webgl",
    watchdog: Number(value("--watchdog") ?? (mode === "drill" ? 3600 : 3000)),
  };
}

export function harnessParams(options, env = process.env) {
  const params = { mode: options.mode, freeze_prototype: options.freeze, env: { KAI007_SERIALIZER: env.KAI007_SERIALIZER ?? "extended" } };
  if (options.mode === "jobs") {
    params.job = options.what;
    params.renderer = options.renderer;
    if (options.fixtures) params.fixtures = options.fixtures;
    if (options.prefocus) params.prefocus = true;
  }
  for (const name of ["KAI007_BENCH_N", "KAI007_BENCH_WORKLOADS"]) if (env[name]) params.env[name] = env[name];
  return params;
}

const targetDir = () => process.env.CARGO_TARGET_DIR || join(homedir(), "Library", "Caches", "kairos", "cargo-target-tauri");

// KAI-075 shared-target rule: crates in the shared CARGO_TARGET_DIR are judged
// fresh by mtime, so another worktree's newer build can pass for this one.
// Touch this crate's inputs first, then prove the binary was relinked.
const CRATE_INPUTS = ["Cargo.toml", "build.rs", "tauri.conf.json", "capabilities/harness.json", "src/main.rs"];

function build(options) {
  const started = Date.now();
  const now = new Date();
  for (const rel of CRATE_INPUTS) utimesSync(join(here, rel), now, now);
  const vite = join(root, "apps", "desktop", "node_modules", "vite", "bin", "vite.js");
  const viteEnv = { ...process.env };
  if (options.cspConfig) viteEnv.KAI_WK_CSP_CONFIG = options.cspConfig;
  execFileSync(process.execPath, [vite, "build", "--config", join(here, "vite.config.mjs")], { stdio: ["ignore", "inherit", "inherit"], env: viteEnv });
  execFileSync("cargo", ["build", "--locked", "--manifest-path", join(here, "Cargo.toml"), ...(options.unstable ? ["--features", "unstable"] : [])], {
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, CARGO_TARGET_DIR: targetDir() },
  });
  const built = join(targetDir(), "debug", "kairos-wk-harness");
  if (statSync(built).mtimeMs < started - 1000) throw new Error(`${built} was not relinked by this build; refusing a possibly foreign binary`);
  // Project rule: never run a binary from the shared target; another
  // worktree's build may replace it. Copy it out right after building.
  mkdirSync(dirname(LOCAL_BINARY), { recursive: true });
  copyFileSync(built, LOCAL_BINARY);
  chmodSync(LOCAL_BINARY, 0o755);
}

/** This worktree's private copy of the harness binary (gitignored). */
const LOCAL_BINARY = join(here, ".bin", "kairos-wk-harness");

function commit() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

export function configFreeze(path) {
  return JSON.parse(readFileSync(path, "utf8")).app?.security?.freezePrototype === true;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.freeze === null) options.freeze = configFreeze(options.cspConfig ?? join(root, "apps", "desktop", "src-tauri", "tauri.conf.json"));
  if (options.cspConfig && !options.build) throw new Error("--csp-config needs a build; drop --no-build");
  if (options.build) build(options);
  if (!options.run) return;
  const binary = LOCAL_BINARY;
  if (!existsSync(binary)) throw new Error(`${binary} is missing; run without --no-build`);
  const env = {
    ...process.env,
    KAI_WK_PAGE: `${options.page}.html`,
    KAI_WK_PARAMS: JSON.stringify(harnessParams(options)),
    KAI_WK_VISIBLE: options.visible ? "1" : "0",
    KAI_WK_REGULAR: options.mode === "drill" ? "1" : "0",
    // Only the human drill needs a focused window; jobs match Electron's unfocused hidden window.
    KAI_WK_FOCUSED: options.mode === "drill" ? "1" : "0",
    KAI_WK_WATCHDOG_S: String(options.watchdog),
    KAI_WK_THROTTLE: options.throttle ? "default" : "disabled",
  };
  const started = new Date().toISOString();
  const child = spawn(binary, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  const lines = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        parsed = { text: line };
      }
      lines.push(parsed);
      console.log(parsed.summary ?? line);
    }
  });
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  const code = await new Promise((resolve) => child.on("exit", (c, signal) => resolve(c ?? (signal ? 128 : 1))));
  if (options.out) {
    const report = {
      job: options.what,
      engine: "wkwebview",
      page: options.page,
      renderer: options.mode === "jobs" ? options.renderer : null,
      freeze_prototype: options.freeze,
      fixtures: options.fixtures,
      window_focused: options.mode === "drill",
      prefocus: options.prefocus,
      background_throttling: options.throttle ? "webkit-default" : "disabled",
      tauri_unstable: options.unstable,
      csp_config: options.page === "index" ? (options.cspConfig ?? "apps/desktop/src-tauri/tauri.conf.json") : null,
      ...PINS,
      commit: commit(),
      exit: code,
      started_at: started,
      generated_at: new Date().toISOString(),
      lines,
    };
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  process.exit(code);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.stack ?? String(error));
    process.exit(2);
  });
}
