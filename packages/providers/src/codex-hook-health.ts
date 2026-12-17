// Trust review mitigation M2, without an app-server (`hooks/list` waits for live test E10): whether a
// launch's Kairos hooks actually run. Codex's first SessionStart arrives only with the first turn (E2),
// and an untrusted or dropped hook is skipped with no event at all (E1, E4). So the hook source starts
// `pending`; the first authenticated hook observation makes it `trusted`; and a launch whose output
// carries Codex's "ignoring unrecognized configuration setting" warning for a `hooks` key makes it
// `unavailable` for that session (KAI-026's E1 re-check: a dotted `hooks.state` flag is ignored with
// only that warning, and the hooks then stay untrusted).
import type { StatusPolicy } from "@kairos/domain";

export type HookHealth = "pending" | "trusted" | "unavailable";

export interface HookHealthState {
  health: HookHealth;
  /** Why it is `unavailable`, for the agent header; never holds a token (the warning names keys only). */
  reason: string | null;
}

export const startHookHealth = (): HookHealthState => ({ health: "pending", reason: null });

// Codex prints, on stderr (a PTY merges it into the terminal output), for example:
//   ERROR codex_app_server: Codex is ignoring 1 unrecognized configuration setting. Check for typos ...
//     session-flags: `hooks.state."/<session-flags>/config.toml:session_start:0:0"` is ignored.
// (E1 run e1b, codex-cli 0.165.0.) ANSI styling is stripped before matching.
const ESC = 0x1b;
const BEL = 0x07;

/** Drops ANSI CSI sequences (ESC [ … final byte 0x40-0x7e) and OSC sequences (ESC ] … BEL or ESC \\). */
function stripAnsi(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) !== ESC) {
      out += text[i];
      continue;
    }
    const next = text[i + 1];
    if (next === "[") {
      for (i += 2; i < text.length && !(text.charCodeAt(i) >= 0x40 && text.charCodeAt(i) <= 0x7e); i += 1);
    } else if (next === "]") {
      for (i += 2; i < text.length && text.charCodeAt(i) !== BEL && !(text.charCodeAt(i) === ESC && text[i + 1] === "\\"); i += 1);
      if (text.charCodeAt(i) === ESC) i += 1;
    } else {
      i += 1;
    }
  }
  return out;
}
const IGNORING = /Codex is ignoring \d+ unrecognized configuration settings?/;
const IGNORED_KEY = /session-flags:\s*`([^`]+)`\s+is ignored/g;

/** The `-c` keys Codex says it ignored, read from launch output. */
export function ignoredSessionFlagKeys(output: string): string[] {
  const text = stripAnsi(output);
  if (!IGNORING.test(text)) return [];
  return [...text.matchAll(IGNORED_KEY)].map((m) => m[1]!);
}

/** Feed launch output (stderr, or PTY output for the TUI). A warning about any `hooks` key marks the source unavailable. */
export function onLaunchOutput(state: HookHealthState, output: string): HookHealthState {
  if (state.health === "unavailable") return state;
  const hooks = ignoredSessionFlagKeys(output).filter((k) => k === "hooks" || k.startsWith("hooks.") || k.startsWith("hooks["));
  if (hooks.length === 0) return state;
  return { health: "unavailable", reason: `Codex ignored ${hooks.length} Kairos hook setting${hooks.length === 1 ? "" : "s"} (${hooks.join(", ")}), so its hooks are untrusted and will not run` };
}

/**
 * Feed each hook observation the sink accepted. `authenticated` is true only for one that arrived on a
 * `hook` connection bound by this runtime's hook token at `hello` and passed `normalizeHook`. The
 * source never leaves `unavailable`: Codex said it dropped part of Kairos's table, so it is not the
 * table Kairos built.
 */
export function onHookObservation(state: HookHealthState, authenticated: boolean): HookHealthState {
  if (!authenticated || state.health !== "pending") return state;
  return { health: "trusted", reason: null };
}

/** The status policy for one session: an unavailable hook source ranks nothing. Pending and trusted keep it. */
export function withHookHealth(policy: StatusPolicy, state: HookHealthState): StatusPolicy {
  if (state.health !== "unavailable") return policy;
  return { ...policy, sources: { ...policy.sources, hook: { ...policy.sources.hook, enabled: false } } };
}
