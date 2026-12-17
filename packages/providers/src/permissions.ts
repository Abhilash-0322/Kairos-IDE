// Permission values keep their saved meanings; provider labels live in the domain catalog.
// Only reviewed manifest facts supply launch flags. Unsupported modes use a verified default
// when available, otherwise the CLI's own configured default (never promise it will ask).
import { gatedValue, type ManifestEntry } from "./manifest.js";
import { PERMISSION_LABELS, type PermissionMode, type PermissionProvider } from "@kairos/domain/agent-permissions";
export * from "@kairos/domain/agent-permissions";

/** The flags this entry verifies for `mode`, or null when the entry does not verify it. */
export function permissionArgs(m: ManifestEntry, mode: PermissionMode): string[] | null {
  const table = gatedValue(m.launch.permission_modes);
  const args = table?.[mode];
  return Array.isArray(args) && args.every((a) => typeof a === "string") ? [...args] : null;
}

export interface PermissionPlan {
  /** The mode this launch runs in: the requested one, or "ask" when the entry does not verify it. */
  mode: PermissionMode;
  /** Flags to add before the user's own arguments; [] for "ask" without a verified flag. */
  args: string[];
  notice: string | null;
}

/** Absent means "ask". `provider` names the CLI in the fallback notice. */
export function permissionPlan(m: ManifestEntry, requested: PermissionMode | undefined, provider: string): PermissionPlan {
  const mode = requested ?? "ask";
  const args = permissionArgs(m, mode);
  if (args !== null) return { mode, args, notice: null };
  if (mode === "ask") return { mode, args: [], notice: null };
  const fallback = permissionArgs(m, "ask");
  const label = PERMISSION_LABELS[m.provider as PermissionProvider]?.[mode] ?? mode;
  return { mode: "ask", args: fallback ?? [], notice: `${label} is not verified for this ${provider} version; ${fallback === null ? "the CLI's configured default applies" : "using its default approval mode"}.` };
}
