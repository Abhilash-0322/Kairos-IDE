// M8 section 7.2 pattern, KAI-068: the Kimi Code adapter. Launches the verified binary in the
// assigned worktree with the user's own arguments; the PTY spawn owns the working directory
// (kimi has no cwd flag). Kimi cannot take Kairos-owned hooks per session (KAI-105 decision D1), so
// status is the main agent's wire log (kimi-wire.ts, transcript rank, from 2.8.1), the process
// source, the heuristic sampler, and the agent's own agent.report observations (shared with the
// generic adapter). Resume continues the bound session with `--session <id>` where the manifest
// verifies it (KAI-159), else a labeled relaunch (M8 section 6.3). Every flag comes from its own
// manifest fact and is added only when that fact is verified (section 7.3 rule 1).
import { join } from "node:path";
import { isAbsolutePath, type Observation } from "@kairos/domain";
import { KIMI_AGENT_FILE } from "@kairos/domain/builtin-agent-instructions";
import {
  PROBE_TIMEOUT_MS,
  reportEnvironment,
  type LaunchRequest,
  type LaunchSpec,
  type ProbeContext,
  type ProbeResult,
  type ProviderAdapter,
  type Refusal,
  type Rejection,
  type ReportBinding,
  type ResumeRequest,
  type TranscriptSource,
  startArgsProblem,
} from "./adapter.js";
import { KIMI_SESSION_ID, kimiWireSource } from "./kimi-wire.js";
import { permissionPlan } from "./permissions.js";
import { agentReportObservation, RELAUNCH_LABEL } from "./generic.js";
import { gatedValue, gates, loadManifest, selectEntry, stateMapFor, unknownEntry, type ManifestEntry } from "./manifest.js";

const VERSION_OUTPUT = /^(\d+\.\d+\.\d+)\s*$/;

const refuse = (code: Refusal["code"], reason: string): Refusal => ({ refused: true, code, reason });

/** A newly reviewed reader may observe existing Kimi code; never change its recorded launch facts. */
export function kimiAdoptedStatusEntry(stored: ManifestEntry, version: string | null, entries: readonly ManifestEntry[] = kimiAdapter.entries): ManifestEntry {
  if (stored.provider !== "kimi" || stored.adapter !== "generic-pty" || version === null || stored.version_range !== version) return stored;
  const reviewed = selectEntry([...entries], "kimi", version, stored.os);
  const transcript = reviewed?.status_sources.find((s) => s.kind === "transcript");
  if (reviewed?.adapter !== "full" || transcript === undefined || gatedValue(transcript.available) !== true || gatedValue(transcript.maps_to_runtime_states) === null) return stored;
  // Only the read-only status source changes in memory. Permissions, hooks, resume capabilities,
  // the recorded version, cwd, home and argv remain the launch's snapshot.
  return { ...stored, adapter: "full", status_sources: [...stored.status_sources.filter((s) => s.kind !== "transcript"), transcript] };
}

/** Only an explicit recorded --session/-S that agrees with the durable binding proves a resume. */
export function kimiResumedSessionId(argv: unknown, bound: string | null): string | null {
  if (bound === null || !KIMI_SESSION_ID.test(bound) || !Array.isArray(argv) || !argv.every((a) => typeof a === "string")) return null;
  let requested: string | null = null;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--continue" || arg === "-c" || arg === "--") return null;
    let target: string | undefined;
    if (arg === "--session" || arg === "-S") target = argv[++i] as string | undefined;
    else if (arg.startsWith("--session=")) target = arg.slice("--session=".length);
    else continue;
    if (requested !== null || target !== bound) return null;
    requested = target;
  }
  return requested;
}

/** Kimi 2.9 options a resume never replays (`kimi --help`): they pick or start another session, or run a prompt. */
const RESUME_DROPS_WITH_VALUE = new Set(["-p", "--prompt", "--agent", "--agent-file"]);
const RESUME_DROPS_OPTIONAL_VALUE = new Set(["-S", "--session"]);
const RESUME_DROPS_BARE = new Set(["-c", "--continue"]);

/**
 * KAI-159: the launch's own arguments as a resume replays them. `--session`/`-S [id]`, `--continue`,
 * `--prompt`, and `--agent`/`--agent-file` (which Kimi refuses beside `--session`) are dropped, so a
 * resume never re-sends a prompt and always continues the session Kairos names.
 */
export function kimiResumeArgs(args: readonly string[]): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    const name = word.startsWith("--") && word.includes("=") ? word.slice(0, word.indexOf("=")) : word;
    const inline = name !== word;
    if (RESUME_DROPS_BARE.has(name)) dropped.push(word);
    else if (RESUME_DROPS_WITH_VALUE.has(name)) dropped.push(...(inline || i + 1 >= args.length ? [word] : [word, args[++i]!]));
    else if (RESUME_DROPS_OPTIONAL_VALUE.has(name)) dropped.push(...(inline || i + 1 >= args.length || args[i + 1]!.startsWith("-") ? [word] : [word, args[++i]!]));
    else kept.push(word);
  }
  return { kept, dropped };
}

/** Starts the context part of the agent file, so a conversation that got one holds it in its saved system prompt. */
export const KIMI_CONTEXT_MARKER = "<!-- Kairos context -->";
export const KIMI_UNVERIFIED_CONTEXT_NOTICE = "Scoped context injection is not verified for this Kimi version.";
export const KIMI_OWN_AGENT_NOTICE = "This launch picks its own Kimi agent or session, so Kimi cannot take the Kairos context.";
export const KIMI_KEPT_CONTEXT_NOTICE = "Kimi keeps a conversation's system prompt, so this resumed agent has the Kairos context from its first launch.";
export const KIMI_NO_CONTEXT_NOTICE = "This conversation started without the Kairos context, and Kimi cannot add it on a resume. A new agent gets it.";

/** Kimi options that choose the agent or session; `--agent-file` cannot be combined with any of them. */
const PICKS_AGENT_OR_SESSION = new Set(["--agent", "--agent-file", "-S", "--session", "-r", "--resume", "-c", "--continue"]);
const picksAgentOrSession = (args: readonly string[]): boolean => args.some((arg) => PICKS_AGENT_OR_SESSION.has(arg.split("=", 1)[0]!) || /^-[Sr]./.test(arg));

/**
 * KAI-219: a Kimi agent definition that is Kimi's default agent (`name: agent`, `${base_prompt}`)
 * plus the Kairos context. `${base_prompt}` is the only variable Kimi fills in an agent file, every
 * time it appears, so a context that quotes it gets a space there; any other `${name}` stays as written.
 */
export function kimiAgentFile(context: string): string {
  return `---\nname: agent\ndescription: Kimi Code with the Kairos context\n---\n\n\${base_prompt}\n\n${KIMI_CONTEXT_MARKER}\n${context.replaceAll("${base_prompt}", () => "$ {base_prompt}")}\n`;
}

function forbiddenIn(args: readonly string[], forbidden: readonly string[]): string | null {
  for (const arg of args) for (const flag of forbidden) if (arg === flag || arg.startsWith(`${flag}=`)) return flag;
  return null;
}

/** `fresh`: a new launch, which appends `start_args` last; a resume never carries them (KAI-099 I1). */
function check(req: LaunchRequest, m: ManifestEntry, fresh: boolean): { binary: string; extra: string[] } | Refusal {
  if (typeof req.binary !== "string" || !isAbsolutePath(req.binary)) return refuse("E_INVALID_ARGUMENT", "Kimi launches from a resolved absolute binary path, never a shell function");
  const problem = fresh ? startArgsProblem(req.start_args) : null;
  if (problem !== null) return refuse("E_INVALID_ARGUMENT", problem);
  const extra = [...(req.argv ?? []), ...(fresh ? (req.start_args ?? []) : [])];
  const forbidden = gatedValue(m.launch.forbidden_flags) ?? [];
  const hit = forbiddenIn(extra, forbidden);
  if (hit !== null) return refuse("E_FORBIDDEN_FLAG", `${hit} is forbidden for Kimi launches`);
  return { binary: req.binary, extra };
}

/** Section 8.1: the ranked sources this entry verifies, beside the process and heuristic ones. */
const transcriptVerified = (m: ManifestEntry): boolean => {
  const source = m.status_sources.find((s) => s.kind === "transcript");
  return m.adapter === "full" && source !== undefined && gates(source.available) && source.available.value === true;
};

function spec(req: LaunchRequest & { binary: string }, extra: string[], notices: string[], hooks: LaunchSpec["runtime"]["hooks"], m: ManifestEntry | null): LaunchSpec {
  return {
    argv: [{ literal: req.binary }, ...extra.map((literal) => ({ literal }))],
    cwd: req.cwd,
    env: reportEnvironment(req),
    files: [],
    expects: { identity: [], status: m !== null && transcriptVerified(m) ? ["transcript", "process", "heuristic"] : ["process", "heuristic"] },
    notices,
    runtime: { provider: "kimi", version: req.runtime_version ?? null, hooks, hook_problems: [] },
  };
}

export const kimiAdapter: ProviderAdapter & { readonly entries: ManifestEntry[] } = {
  provider: "kimi",
  entries: loadManifest().filter((e) => e.provider === "kimi"),
  /** The newest reviewed entry's map; the status engine reads each generation's own entry (stateMapFor). */
  get stateMap() {
    const newest = [...this.entries].sort((a, b) => (a.reviewed.at < b.reviewed.at ? 1 : -1))[0];
    return newest ? stateMapFor(newest) : {};
  },

  async probe(ctx: ProbeContext): Promise<ProbeResult> {
    const run = await ctx.run([ctx.binary, "--version"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    const version = run && !run.timedOut && run.code === 0 ? (VERSION_OUTPUT.exec(run.stdout.trim())?.[1] ?? null) : null;
    const entry = version === null ? null : selectEntry(this.entries, "kimi", version, ctx.os);
    if (entry !== null) return { version, entry, matched: true, notice: null };
    const notice =
      version === null
        ? `The Kimi version probe ${run?.timedOut ? "timed out" : "failed"}: every capability is unknown, and the agent runs with generic behavior.`
        : `kimi ${version} is outside every reviewed range (${this.entries.map((e) => e.version_range).join(", ") || "none"}): every capability is unknown, and the agent runs with generic behavior.`;
    return { version, entry: unknownEntry("kimi", version, ctx.os), matched: false, notice };
  },

  launchSpec(req: LaunchRequest, m: ManifestEntry): LaunchSpec | Refusal {
    const ok = check(req, m, true);
    if ("refused" in ok) return ok;
    const perms = permissionPlan(m, req.permissions, "Kimi");
    const permNotice = perms.notice === null ? [] : [perms.notice];
    if (m.adapter !== "full") return spec({ ...req, binary: ok.binary }, ok.extra, ["No reviewed manifest entry covers this Kimi version: generic behavior.", ...(req.context?.text ? [KIMI_UNVERIFIED_CONTEXT_NOTICE] : []), ...permNotice], "none", null);
    if (!gates(m.launch.supported) || m.launch.supported.value !== true) return refuse("E_LAUNCH_UNSUPPORTED", "the manifest does not mark this Kimi launch supported");
    const text = req.context?.text ?? "";
    const contextNotice = text === "" ? null
      : gatedValue(m.launch.context_file_flag) !== "--agent-file" || req.runtime_dir === undefined ? KIMI_UNVERIFIED_CONTEXT_NOTICE
      : picksAgentOrSession(ok.extra) ? KIMI_OWN_AGENT_NOTICE : null;
    const inject = text !== "" && contextNotice === null;
    return {
      ...spec({ ...req, binary: ok.binary }, [...(inject ? ["--agent-file", join(req.runtime_dir!, KIMI_AGENT_FILE)] : []), ...perms.args, ...ok.extra], [...(contextNotice === null ? [] : [contextNotice]), ...permNotice], "none", m),
      files: inject ? [{ name: KIMI_AGENT_FILE, contents: kimiAgentFile(text), mode: 0o600 }] : [],
    };
  },

  /**
   * Section 6.3, KAI-159: where the manifest verifies resume by conversation id, `--session <id>` with
   * the permission flags and the launch's own arguments minus session pickers and prompts; never a
   * prompt. Else a labeled relaunch. Kimi restores the conversation's saved system prompt and takes no
   * agent file on a resume (KAI-219), so this delivers no context and says which one the agent has.
   */
  resumeSpec(req: ResumeRequest, m: ManifestEntry): LaunchSpec | Refusal {
    const ok = check(req, m, false);
    if ("refused" in ok) return ok;
    const by = gates(m.resume.supported) && m.resume.supported.value === true ? gatedValue(m.resume.by) : null;
    const perms = permissionPlan(m, req.permissions, "Kimi");
    const permNotice = perms.notice === null ? [] : [perms.notice];
    if (by === "relaunch") return spec({ ...req, binary: ok.binary }, [...perms.args, ...ok.extra], [RELAUNCH_LABEL, ...permNotice], "none", m);
    if (by !== "conversation_id" || m.adapter !== "full") return refuse("E_RESUME_NOT_AVAILABLE", "resume is not verified for this Kimi version");
    const id = req.provider_session_id;
    if (typeof id !== "string" || !KIMI_SESSION_ID.test(id)) return refuse("E_RESUME_NOT_AVAILABLE", "no recorded Kimi session id");
    const { kept, dropped } = kimiResumeArgs(ok.extra);
    const notices = dropped.length === 0 ? [] : [`This resume does not replay ${dropped.length} launch argument${dropped.length === 1 ? "" : "s"} that would pick another session or send a prompt.`];
    if (req.context?.text) notices.push(req.kimi_context_saved === true ? KIMI_KEPT_CONTEXT_NOTICE : KIMI_NO_CONTEXT_NOTICE);
    return { ...spec({ ...req, binary: ok.binary }, ["--session", id, ...perms.args, ...kept], [...notices, ...permNotice], "none", m), context_in_conversation: true };
  },

  /** Section 7.1: the wire log, only where the entry verifies it (rule 1); otherwise no transcript. */
  transcriptSource(m: ManifestEntry): TranscriptSource | null {
    return transcriptVerified(m) ? kimiWireSource(m) : null;
  },

  /** No Kairos-owned hooks: the agent's own agent.report observations, validated in generic.ts. */
  normalizeHook(raw: unknown, m: ManifestEntry, binding: ReportBinding): Observation | Rejection {
    return agentReportObservation(raw, m, binding);
  },
};
