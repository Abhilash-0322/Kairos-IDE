// Strategy section 6.1: find a working Tailscale CLI. Absolute probes come first because a GUI
// app launched from Finder inherits a minimal PATH. Leftover files from an earlier install (this
// Mac still has a Standalone-era /Library/Tailscale/ipnport) prove nothing, so every candidate
// must answer `version`.
import { realpathSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { Runner } from "./runner.js";

export type TailscaleBinary = { path: string; variant: "homebrew" | "app" | "standalone-cli" | "path" | "override"; env: Record<string, string> };

export const APP_BINARY = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
export const VERSION_TIMEOUT_MS = 3_000;

/**
 * The bundled app binary starts the GUI unless TAILSCALE_BE_CLI is set, and then exits 0 with a
 * GUI error instead of a version, so the exit code alone proves nothing.
 */
const APP_ENV: Readonly<Record<string, string>> = { TAILSCALE_BE_CLI: "1" };

/** `tailscale version` prints the short version (for example `1.96.4`) on its first line. */
const VERSION_LINE = /^\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]*)?$/;

export function parseVersion(stdout: string): string | null {
  const first = stdout.split("\n", 1)[0]?.trim() ?? "";
  return VERSION_LINE.test(first) ? first : null;
}

/** Homebrew installs a symlink into its Cellar; on Intel Macs that link lives in /usr/local/bin. */
function looksHomebrew(path: string): boolean {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // A path we cannot resolve keeps its probe-order variant.
  }
  return /\/Cellar\/tailscale\//.test(real) || real.startsWith("/opt/homebrew/");
}

export async function locateTailscale(opts: { runner: Runner; env: NodeJS.ProcessEnv; exists(path: string): boolean }): Promise<TailscaleBinary | null> {
  const candidates: TailscaleBinary[] = [];
  const override = opts.env["KAIROS_TAILSCALE_BIN"];
  if (override !== undefined && override !== "" && isAbsolute(override)) {
    // An override pointing at the app bundle still needs the CLI switch.
    candidates.push({ path: override, variant: "override", env: override === APP_BINARY ? { ...APP_ENV } : {} });
  }
  candidates.push({ path: APP_BINARY, variant: "app", env: { ...APP_ENV } });
  candidates.push({ path: "/usr/local/bin/tailscale", variant: "standalone-cli", env: {} });
  candidates.push({ path: "/opt/homebrew/bin/tailscale", variant: "homebrew", env: {} });
  for (const dir of (opts.env["PATH"] ?? "").split(delimiter)) {
    if (dir !== "" && isAbsolute(dir)) candidates.push({ path: join(dir, "tailscale"), variant: "path", env: {} });
  }

  const tried = new Set<string>();
  for (const candidate of candidates) {
    if (tried.has(candidate.path)) continue;
    tried.add(candidate.path);
    if (!opts.exists(candidate.path)) continue;
    const result = await opts.runner(candidate.path, ["version"], { timeoutMs: VERSION_TIMEOUT_MS, env: candidate.env });
    if (result.timedOut || result.code !== 0 || parseVersion(result.stdout) === null) continue;
    if (candidate.variant === "standalone-cli" && looksHomebrew(candidate.path)) return { ...candidate, variant: "homebrew" };
    return candidate;
  }
  return null;
}

/** True for the variants whose daemon is the Tailscale app's extension, fixed by opening the app. */
export function isAppVariant(bin: TailscaleBinary): boolean {
  if (bin.variant === "app" || bin.variant === "standalone-cli") return true;
  if (bin.variant === "override") return bin.path === APP_BINARY;
  return false;
}
