// Every Tailscale CLI call goes through a Runner, so tests replay recorded output and kairosd
// decides when the CLI runs (never on a GUI timer: strategy section 1, lesson 3).
import { spawn as nodeSpawn } from "node:child_process";

export type RunResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

export type Runner = (file: string, args: string[], opts: { timeoutMs: number; env?: Record<string, string> }) => Promise<RunResult>;

export type Spawn = typeof import("node:child_process").spawn;

/** Bytes kept per stream; `status --json` on a large tailnet is the biggest output we read. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * A Runner on top of a `spawn` function. `opts.env` is added to the parent environment rather than
 * replacing it, so the CLI keeps HOME and PATH. A timed-out child is killed with SIGKILL: a CLI
 * that stops answering is not worth a graceful shutdown. A spawn failure (for example ENOENT)
 * resolves with `code: null` and the error text in stderr; a Runner never throws.
 */
export function spawnRunner(spawn: Spawn): Runner {
  return (file, args, opts) =>
    new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const finish = (code: number | null, extra = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr: stderr + extra, timedOut });
      };
      let child: ReturnType<Spawn>;
      try {
        child = spawn(file, args, { env: { ...process.env, ...opts.env }, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        resolve({ code: null, stdout: "", stderr: String(error), timedOut: false });
        return;
      }
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, opts.timeoutMs);
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk;
      });
      child.on("error", (error) => finish(null, String(error)));
      child.on("close", (code) => finish(code));
    });
}

/** The production Runner, on `node:child_process`. */
export const nodeRunner: Runner = spawnRunner(nodeSpawn);
