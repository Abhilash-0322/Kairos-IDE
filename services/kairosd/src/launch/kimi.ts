// The Kimi binding for pipeline P1 (KAI-068). kairosd probes the binary and hands the adapter
// the probe version. Kimi takes no Kairos-owned hooks (KAI-105 decision D1), so a launch carries
// only the binary, the user's argv, the agent file with the Kairos context (KAI-219), and the report
// environment; status comes from the wire log in the Kimi home, which the transcript driver reads
// (provider_home).
import { join } from "node:path";
import { KIMI_CONTEXT_MARKER, kimiAdapter, kimiSavedPromptHolds } from "@kairos/providers";
import { readFile } from "node:fs/promises";
import { parseKimiModels } from "../model-catalog.js";
import { probeRun } from "./codex.js";
import type { ProviderBinding } from "./pipeline.js";
import { providerBinary } from "./resolve-binary.js";

/** Kimi Code reads its thinking effort from KIMI_MODEL_THINKING_EFFORT. These are always accepted (Focus Queue's kimiEffortLevels), and any other its own config.toml lists for a model (KAI-242). */
export const KIMI_EFFORTS: readonly string[] = ["low", "high", "max"];

export interface KimiBindingOptions {
  /** The daemon's environment (PATH and HOME for the probe). */
  env: Record<string, string | undefined>;
}

export function kimiBinding(options: KimiBindingOptions): ProviderBinding {
  return {
    adapter: kimiAdapter,
    async prepare(input) {
      const opts = input.options;
      // KAI-099: no binary means the installed Kimi CLI (resolve-binary.ts); an explicit one must be absolute.
      const binary = providerBinary("kimi", opts["binary"], options.env);
      const effort = opts["effort"];
      // The home Kimi itself uses: KIMI_CODE_HOME, else ~/.kimi-code (bootstrap.ts:173 at 2.8.1). The
      // fresh environment keeps KIMI_CODE_HOME (the manifest's home_env), so the agent sees the same one.
      const home = options.env["KIMI_CODE_HOME"] || (options.env["HOME"] ? join(options.env["HOME"], ".kimi-code") : undefined);
      if (effort !== undefined && (typeof effort !== "string" || !KIMI_EFFORTS.includes(effort))) {
        const config = home === undefined ? "" : await readFile(join(home, "config.toml"), "utf8").catch(() => "");
        const offered = [...new Set([...KIMI_EFFORTS, ...parseKimiModels(config).flatMap((m) => m.efforts)])];
        if (typeof effort !== "string" || !offered.includes(effort)) throw new Error(`provider_options.effort must be one of ${offered.join(", ")}`);
      }
      const env: Record<string, string> = {};
      for (const key of ["PATH", "HOME"]) if (options.env[key] !== undefined) env[key] = options.env[key]!;
      const probe = await kimiAdapter.probe({
        os: "macos",
        binary,
        run: (argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env }),
      });
      return {
        ...(home === undefined ? {} : { provider_home: home }),
        entry: probe.entry,
        version: probe.version,
        request: {
          binary,
          runtime_version: probe.version,
          // A resume keeps the conversation's saved system prompt; the adapter says whether it has the context.
          ...(typeof input.provider_session_id === "string" && home !== undefined ? { kimi_context_saved: kimiSavedPromptHolds(home, input.provider_session_id, KIMI_CONTEXT_MARKER) } : {}),
          ...(Array.isArray(opts["argv"]) ? { argv: opts["argv"] as string[] } : {}),
        },
        // Each worktree is a new folder to Kimi; its trust dialog would stop the agent (Focus Queue sets the same).
        env: { KIMI_CODE_TRUST_WORKSPACE: { literal: "1" }, ...(typeof effort === "string" ? { KIMI_MODEL_THINKING_EFFORT: { literal: effort } } : {}) },
      };
    },
  };
}
