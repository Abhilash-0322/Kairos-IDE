// KAI-191 (M12 section 13): jobs on a cluster node. A node whose owner set up a job folder runs them
// through that folder's queue, so the owner's limits hold; any other node runs them from
// ~/.kairos-node/jobs/. Every remote script is POSIX sh, given to /bin/sh as one quoted word with its
// values as arguments, so the node's login shell never reads a job name, a path or a command.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../runner.js";
import { isNodeName, runOnNode } from "./ssh.js";

/** How Kairos runs jobs on one node. `queue`: the job folder its owner set up, an absolute path there. */
export type NodeConfig = { queue?: string };

/** One job, as the KSP schema's NodeJob. */
export type NodeJob = { name: string; state: "waiting" | "running" | "finished"; exit_code: number | null; started_at: string | null; ended_at: string | null };

export type NodeErrorKind = "unreachable" | "config" | "refused";
export class NodeError extends Error {
  readonly kind: NodeErrorKind;
  constructor(kind: NodeErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

// ---- the stored configuration

export const nodeConfigPath = (support: string): string => join(support, "nodes.json");

function readAll(support: string): Record<string, NodeConfig> {
  const path = nodeConfigPath(support);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new NodeError("config", `cannot read ${path}: ${(error as Error).message}`);
  }
  // A broken file is an error, never "no queue": that would run jobs past the owner's limits.
  const bad = () => new NodeError("config", `${path} is not a valid node configuration; fix it, or remove it and run kairos node configure again`);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw bad(); }
  const nodes = (parsed as { nodes?: unknown } | null)?.nodes;
  if (typeof nodes !== "object" || nodes === null || Array.isArray(nodes)) throw bad();
  for (const value of Object.values(nodes)) {
    if (typeof value !== "object" || value === null || (value.queue !== undefined && !isQueuePath(value.queue))) throw bad();
  }
  return Object.assign(Object.create(null) as object, nodes) as Record<string, NodeConfig>;
}

/** An absolute path without a trailing slash or a control character. */
export const isQueuePath = (value: unknown): value is string => typeof value === "string" && /^\/[^\p{Cc}]*[^/\p{Cc}]$/u.test(value);

export function readNodeConfig(support: string, node: string): NodeConfig {
  return readAll(support)[node] ?? {};
}

/** Stores one node's configuration; `{}` forgets it. */
export function writeNodeConfig(support: string, node: string, config: NodeConfig): void {
  if (!isNodeName(node)) throw new TypeError(`not a node name: ${JSON.stringify(node)}`);
  if (config.queue !== undefined && !isQueuePath(config.queue)) throw new TypeError("the queue folder must be an absolute path");
  const nodes = readAll(support);
  if (config.queue === undefined) delete nodes[node];
  else nodes[node] = { queue: config.queue };
  mkdirSync(support, { recursive: true, mode: 0o700 });
  const path = nodeConfigPath(support);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ nodes }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

// ---- remote scripts

/** One quoted word. Always quoted: zsh expands a bare `=word`, and a login shell may be zsh. */
export const quoteWord = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** A shell line that runs `script` in /bin/sh, with `args` as $1 and up, whatever the login shell is. */
export const shLine = (script: string, args: readonly string[]): string => `exec /bin/sh -c ${[script, "kairos-node", ...args].map(quoteWord).join(" ")}`;

/** `$1`: the owner's job folder, or empty for `~/.kairos-node`. Sets $q (1 with a queue) and $b, the root. */
const ROOT = `
b=$1; q=1
if [ -z "$b" ]; then q=0; b=$HOME/.kairos-node
elif [ ! -d "$b/queue" ] || [ ! -r "$b/queue" ]; then echo "no job folder at $b, or it cannot be read" >&2; exit 66; fi
`;

/**
 * `state_of <name>` sets $state (waiting, running, finished, or none) and $d, the job's output folder.
 * With a queue the folder's own state decides; else the job's result, and whether its supervisor lives.
 */
const STATE = `
alive() {
  p=; [ -f "$1/pid" ] && read -r p _ < "$1/pid"
  case $p in ''|*[!0-9]*) return 1;; esac
  case $(ps -ww -o args= -p "$p" 2>/dev/null) in *"kairos-job $1 "*) return 0;; esac
  return 1
}
state_of() {
  state=none
  if [ $q = 1 ]; then
    d=$b/out/$1
    if [ -f "$b/queue/$1.job" ]; then state=waiting
    elif [ -f "$b/queue/running/$1.job" ]; then state=running
    elif [ -f "$d/RESULT.json" ] || [ -f "$b/queue/done/$1.job" ] || [ -f "$b/queue/rejected/$1.job" ]; then state=finished
    elif [ -f "$b/queue/running/$1.job" ]; then state=running; fi
  else
    d=$b/jobs/$1
    if [ -f "$d/RESULT.json" ]; then state=finished
    elif [ -d "$d" ]; then
      if alive "$d"; then state=running; else state=finished; fi
    fi
  fi
}
result_of() { [ -f "$d/RESULT.json" ] && head -c 4096 "$d/RESULT.json" | tr -d '\\n\\t\\r'; }
`;

/** One line per job: state, start time, RESULT.json, name. A name with a line break is left out. */
const LIST = `${ROOT}${STATE}
nl='
'
emit() {
  case $1 in *"$nl"*|'') return;; esac
  state_of "$1"
  [ $state = none ] && return
  s=
  if [ $state = running ]; then
    if [ -f "$d/started" ]; then read -r s < "$d/started"
    else s=$(stat -c %W "$d/run.log" 2>/dev/null || stat -f %B "$d/run.log" 2>/dev/null); fi
  fi
  r=; [ $state = finished ] && r=$(result_of)
  printf 'kairos-job\\t%s\\t%s\\t%s\\t%s\\n' "$state" "$s" "$r" "$1"
}
if [ $q = 1 ]; then
  for f in "$b/queue/running/"*.job "$b/queue/"*.job; do [ -f "$f" ] && { f=\${f##*/}; emit "\${f%.job}"; }; done
  ls -t "$b/out" 2>/dev/null | head -n 60 | while IFS= read -r n; do
    [ -d "$b/out/$n" ] && [ ! -f "$b/queue/$n.job" ] && [ ! -f "$b/queue/running/$n.job" ] && emit "$n"
  done
else
  ls -t "$b/jobs" 2>/dev/null | head -n 60 | while IFS= read -r n; do emit "$n"; done
fi
echo kairos-end
`;

/** A NodeJob list never holds more than this many jobs (the schema's limit). */
export const MAX_LISTED_JOBS = 50;

const iso = (seconds: string | undefined): string | null => {
  const at = Number(seconds);
  return Number.isSafeInteger(at) && at > 0 && at < 10_000_000_000 ? new Date(at * 1000).toISOString() : null;
};

/** The last `"exit":N,"started":N,"ended":N` in a RESULT.json. The runner does not escape a name, so this never parses it as JSON. */
export function parseResult(text: string): { exit_code: number; started_at: string | null; ended_at: string | null } | null {
  const found = [...text.matchAll(/"exit":(-?\d{1,9}),"started":(\d{1,12}),"ended":(\d{1,12})/g)].at(-1);
  return found === undefined ? null : { exit_code: Number(found[1]), started_at: iso(found[2]), ended_at: iso(found[3]) };
}

export function parseJobs(stdout: string): NodeJob[] {
  const jobs: NodeJob[] = [];
  for (const line of stdout.split("\n")) {
    const [tag, state, started, result, ...name] = line.split("\t");
    const job = name.join("\t");
    if (tag !== "kairos-job" || (state !== "waiting" && state !== "running" && state !== "finished") || job === "" || job.length > 128) continue;
    const end = state === "finished" ? parseResult(result ?? "") : null;
    jobs.push({ name: job, state, exit_code: end?.exit_code ?? null, started_at: end?.started_at ?? iso(started), ended_at: end?.ended_at ?? null });
  }
  const order = { running: 0, waiting: 1, finished: 2 };
  return jobs.sort((a, b) => order[a.state] - order[b.state] || (b.ended_at ?? "").localeCompare(a.ended_at ?? "")).slice(0, MAX_LISTED_JOBS);
}

/** The last useful line ssh or the script printed, for a message. */
export const lastLine = (stderr: string): string => stderr.split("\n").map((line) => line.trim()).filter((line) => line !== "").at(-1)?.slice(0, 300) ?? "";

export const unreachable = (node: string, stderr: string): NodeError =>
  new NodeError("unreachable", `${node} does not answer over ssh${lastLine(stderr) === "" ? "" : `: ${lastLine(stderr)}`}`);

/**
 * The node's jobs: running, then waiting, then finished with the newest first, at most 50. With a queue
 * folder that includes jobs other tools put there. Throws a NodeError.
 */
export async function listJobs(runner: Runner, node: string, config: NodeConfig = {}, options: { timeoutMs?: number; home?: string } = {}): Promise<NodeJob[]> {
  const result = await runOnNode(runner, node, shLine(LIST, [config.queue ?? ""]), { timeoutMs: options.timeoutMs ?? 15_000, ...(options.home === undefined ? {} : { home: options.home }) });
  if (result.unreachable) throw unreachable(node, result.stderr);
  if (result.code !== 0 || !result.stdout.includes("kairos-end")) throw new NodeError("refused", `${node}: ${lastLine(result.stderr) || "the job list could not be read"}`);
  return parseJobs(result.stdout);
}
