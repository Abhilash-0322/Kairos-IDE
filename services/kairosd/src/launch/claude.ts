// The Claude Code binding for pipeline P1 (KAI-105). kairosd resolves the installed `claude`, probes
// its version, installs Kairos's hook client (the same byte-identical client Codex runs) and inspects
// it per launch (M3). Kairos's `--settings` value sets `disableAllHooks: false`, because a user may
// turn hooks off in `~/.claude/settings.json`. That would also wake hooks the user turned off, so this
// binding reads (never writes) the user's settings, plugin registry, and the worktree's `.claude`
// settings: an enabled plugin that declares hooks is turned off for this agent only (Focus Queue's
// pluginOverrides), and any other hook Kairos would wake turns Kairos's hooks off for the launch.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { claudeAdapter, inspectHookClient, type HookClientFacts } from "@kairos/providers";
import { installHookClient, probeRun } from "./codex.js";
import type { ProviderBinding } from "./pipeline.js";
import { providerBinary } from "./resolve-binary.js";

export interface ClaudeBindingOptions {
  /** `<support>`: the hook client installs under `hooks/codex/<hash>/` here, owner-only. */
  supportDir: string;
  /** kairosd's KSP socket: the hook client's hello target. */
  socketPath: string;
  /** The daemon's environment (PATH and HOME for the probe; CLAUDE_CONFIG_DIR for Claude's home). */
  env: Record<string, string | undefined>;
  /** The node the hook client runs under; default: kairosd's own. */
  node?: string;
  resolveBinary?: (given: unknown) => string;
  trace?: (event: string, fields: object) => void;
}

/** Claude's data folder as the agent will see it: `$CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeHome(env: Record<string, string | undefined>): string {
  return env["CLAUDE_CONFIG_DIR"] ?? join(env["HOME"] ?? "", ".claude");
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const declaresHooks = (settings: Record<string, unknown> | null): boolean => {
  const hooks = settings?.["hooks"];
  return typeof hooks === "object" && hooks !== null && Object.keys(hooks).length > 0;
};

/** Whether an installed plugin declares hooks (`hooks/hooks.json`, or `hooks` in its plugin.json). */
function pluginDeclaresHooks(installPath: string): boolean {
  if (existsSync(join(installPath, "hooks", "hooks.json"))) return true;
  return readJson(join(installPath, ".claude-plugin", "plugin.json"))?.["hooks"] !== undefined;
}

/**
 * What `disableAllHooks: false` would wake beyond Kairos's own hooks, read-only. Only relevant when
 * the user's settings disable all hooks; otherwise every hook already runs as the user configured.
 */
export function claudeHookGuards(home: string, cwd: string): { plugin_overrides: Record<string, boolean>; problems: string[] } {
  const user = readJson(join(home, "settings.json"));
  if (user?.["disableAllHooks"] !== true) return { plugin_overrides: {}, problems: [] };
  const problems: string[] = [];
  if (declaresHooks(user)) problems.push("the user's Claude settings declare hooks that disableAllHooks turns off");
  for (const name of ["settings.json", "settings.local.json"]) {
    if (declaresHooks(readJson(join(cwd, ".claude", name)))) problems.push(`the worktree's .claude/${name} declares hooks that disableAllHooks turns off`);
  }
  const enabled = user["enabledPlugins"];
  const installed = (readJson(join(home, "plugins", "installed_plugins.json"))?.["plugins"] ?? {}) as Record<string, unknown>;
  const plugin_overrides: Record<string, boolean> = {};
  if (typeof enabled === "object" && enabled !== null) {
    for (const [name, on] of Object.entries(enabled as Record<string, unknown>)) {
      if (on !== true) continue;
      const installs = Array.isArray(installed[name]) ? (installed[name] as unknown[]) : [installed[name]];
      const paths = installs.map((i) => (typeof i === "object" && i !== null ? (i as Record<string, unknown>)["installPath"] : undefined)).filter((p): p is string => typeof p === "string");
      if (paths.some(pluginDeclaresHooks)) plugin_overrides[name] = false;
    }
  }
  return { plugin_overrides, problems };
}

export function claudeBinding(options: ClaudeBindingOptions): ProviderBinding {
  let script: string | null = null;
  return {
    adapter: claudeAdapter,
    async prepare(input) {
      const opts = input.options;
      // KAI-099: no binary means the installed Claude Code (resolve-binary.ts); an explicit one must be absolute.
      const binary = (options.resolveBinary ?? ((given: unknown) => providerBinary("claude", given, options.env)))(opts["binary"]);
      const env: Record<string, string> = {};
      for (const key of ["PATH", "HOME", "CLAUDE_CONFIG_DIR"]) if (options.env[key] !== undefined) env[key] = options.env[key]!;
      const probe = await claudeAdapter.probe({ os: "macos", binary, run: (argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env }) });
      const home = claudeHome(options.env);
      let client: HookClientFacts | null = null;
      try {
        script ??= installHookClient(options.supportDir);
        client = inspectHookClient({ node: realpathSync(options.node ?? process.execPath), script, socket: options.socketPath });
      } catch (error) {
        script = null; // No installed client: hooks off for this launch, never a failed launch (M3).
        options.trace?.("launch.claude_hooks_off", { problem: (error as Error).message.slice(0, 200) });
      }
      let realHome = home;
      try {
        realHome = realpathSync(home);
      } catch {
        /* Claude creates its home on first run; the plain path still names it. */
      }
      const guards = claudeHookGuards(home, input.cwd);
      return {
        entry: probe.entry,
        version: probe.version,
        provider_home: home,
        request: {
          binary,
          runtime_version: probe.version,
          ...(Array.isArray(opts["argv"]) ? { argv: opts["argv"] as string[] } : {}),
          claude_hooks: { client, home: realHome, plugin_overrides: guards.plugin_overrides, problems: guards.problems },
        },
      };
    },
  };
}
