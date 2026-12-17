// The Codex binding for pipeline P1 (KAI-036's handoff, launch side; trust review M3, M11, M13).
// kairosd probes the binary, installs Kairos's hook client byte for byte into a versioned
// owner-only folder under <support> (never a worktree, CODEX_HOME, or a temp root), inspects it per
// launch, and hands the adapter the codex_home realpath, the $TMPDIR realpath, and the probe
// version. A launch the adapter refuses fails; anything wrong with the hook client only turns
// hooks off for that launch (the spec's runtime.hook_problems says why).
import { providerBinary } from "./resolve-binary.js";
import { directCommand } from "../windows-command.js";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_HOOK_CLIENT_SHA256, CODEX_HOOK_CLIENT_SOURCE, codexAdapter, inspectHookClient, type HookClientFacts, type ProbeRun } from "@kairos/providers";
import type { ProviderBinding } from "./pipeline.js";

export interface CodexBindingOptions {
  /** `<support>`: the hook client installs under `hooks/codex/<hash>/` here, owner-only. */
  supportDir: string;
  /** kairosd's KSP socket: the hook client's hello target. */
  socketPath: string;
  /** The daemon's environment (HOME for the default CODEX_HOME, TMPDIR for tmp_roots). */
  env: Record<string, string | undefined>;
  /** The node the hook client runs under; default: kairosd's own. */
  node?: string;
  /** KAI-099: finds the installed codex when a launch names no binary; tests inject one. */
  resolveBinary?: (given: unknown) => string;
}

/** The installed hook client script, byte for byte CODEX_HOOK_CLIENT_SOURCE, in a 0700 folder tree. */
export function installHookClient(supportDir: string): string {
  const hooks = join(supportDir, "hooks");
  const codex = join(hooks, "codex");
  // Versioned by the client's own hash: an older install never shadows a new one.
  const dir = join(codex, CODEX_HOOK_CLIENT_SHA256.slice(0, 16));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(hooks, 0o700);
  chmodSync(codex, 0o700);
  chmodSync(dir, 0o700);
  const script = join(dir, "codex-hook-client.mjs");
  copyFileSync(CODEX_HOOK_CLIENT_SOURCE, script);
  chmodSync(script, 0o600);
  return script;
}

/** Runs one probe argv with a timeout; shared by the provider bindings (Codex, Kimi). */
export function probeRun(argv: string[], options: { timeoutMs: number; env: Record<string, string> }): Promise<ProbeRun> {
  return new Promise((resolve) => {
    const [program, ...args] = directCommand(argv);
    const child = spawn(program!, args, { env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null, true);
    }, options.timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", () => finish(null, false));
    child.on("close", (code) => finish(code, false));
  });
}

/** `-c projects={"<dir>"={trust_level="trusted"}}`: the whole table, since `-c` keys split on the dots in `.worktrees`. */
export function codexTrustArgs(directory: string): string[] {
  const path = directory.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return ["-c", `projects={"${path}"={trust_level="trusted"}}`];
}

export function codexBinding(options: CodexBindingOptions): ProviderBinding {
  let script: string | null = null;
  return {
    adapter: codexAdapter,
    async prepare(input) {
      const opts = input.options;
      // KAI-099: no binary means the installed Codex CLI (resolve-binary.ts); an explicit one must be absolute.
      const binary = (options.resolveBinary ?? ((given: unknown) => providerBinary("codex", given, options.env)))(opts["binary"]);
      // M11: CODEX_HOME defaults to Codex's own (~/.codex); the adapter refuses one the agent could write.
      const ownHome = options.env["HOME"] ? join(options.env["HOME"], ".codex") : ".codex";
      // Codex makes its own folder on its first start, but stops when CODEX_HOME names a missing one. Made here, a
      // Codex nobody has signed in to yet opens its sign-in in the terminal instead of failing to start (KAI-240).
      if (typeof opts["codex_home"] !== "string" && options.env["HOME"]) mkdirSync(ownHome, { recursive: true, mode: 0o700 });
      const codexHome = realpathSync(typeof opts["codex_home"] === "string" ? opts["codex_home"] : ownHome);
      const env: Record<string, string> = {};
      for (const key of ["PATH", "HOME"]) if (options.env[key] !== undefined) env[key] = options.env[key]!;
      const probe = await codexAdapter.probe({
        os: "macos",
        binary,
        run: (argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env: { ...env, CODEX_HOME: codexHome } }),
      });
      try {
        script ??= installHookClient(options.supportDir);
      } catch {
        script = null; // An install that fails turns hooks off; it never fails the launch (M3).
      }
      let hookClient: HookClientFacts | null = null;
      if (script !== null) {
        try {
          hookClient = inspectHookClient({ node: realpathSync(options.node ?? process.execPath), script, socket: options.socketPath });
        } catch {
          hookClient = null; // No installed client to inspect: hooks off for this launch (M3).
        }
      }
      const tmpRoots = [realpathSync(options.env["TMPDIR"] ?? tmpdir())];
      return {
        entry: probe.entry,
        version: probe.version,
        request: {
          binary,
          codex_home: codexHome,
          tmp_roots: tmpRoots,
          runtime_version: probe.version,
          hook_client: hookClient,
          // KAI-099: each worktree is a new folder to Codex, and its trust prompt would stop the agent.
          // Focus Queue trusts the folder for this run only, unsaved (codexWorkspaceArguments).
          argv: [...codexTrustArgs(input.cwd), ...(Array.isArray(opts["argv"]) ? opts["argv"] as string[] : [])],
        },
        // resolveLaunch starts the agent's environment fresh; this launch's CODEX_HOME rides the spec.
        env: { CODEX_HOME: { literal: codexHome } },
      };
    },
  };
}
