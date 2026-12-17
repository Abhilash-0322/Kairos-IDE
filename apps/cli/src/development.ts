// KAI-110 lane 1: `kairos development <project_id> ...`, Focus Queue's `development` command
// (FocusQueueSession main.swift developmentCommand) over development.get and development.mutate.
// `show` prints the process JSON and `modules` the module folder listing, as Focus Queue's command
// emits them. Every change is one journaled development.mutate with a receipt, so a lost answer is
// retried with the same command_id and never applies twice. Usage errors and Focus Queue's
// command failures (no process, guidelines off) exit before anything is sent.
import {
  DEVELOPMENT_PHASES,
  MODULE_REVIEW_ORDERS,
  PHASE_TITLES,
  STEP_STATUSES,
  currentStep,
  encodeDevelopmentProcess,
  stepStatus,
  usesPlanningGuidelines,
  type DevelopmentProcess,
} from "@kairos/domain/development";
import { UsageError } from "./args.js";
import { EXIT, type ExitCode } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { runMutation } from "./runner.js";
import type { WorkspaceDeps } from "./workspace.js";

export const DEVELOPMENT_USAGE = `  kairos development <project_id> show | modules   (the development process is experimental)
  kairos development <project_id> enable | disable
  kairos development <project_id> phase <planning|phase0|implementation|prerelease|release>
  kairos development <project_id> step <step> <pending|inProgress|done|accepted>
  kairos development <project_id> link <KEY> <step|none> [module]
  kairos development <project_id> unlink <KEY>
  kairos development <project_id> depends <KEY> [<PREREQ> ...]
  kairos development <project_id> modules parallel|sequential
  kairos development <project_id> guidelines on|off
  kairos development <project_id> artifact <catalog-file> <project-file|default>
  kairos development <project_id> module add <name> [file]`;

type GetBody = {
  project_id: string;
  project_name?: string;
  process: DevelopmentProcess | null;
  project_dir: string;
  module_folder?: string;
  module_files: { file: string; path: string; location: string; module_id?: string; title: string; tracked_as?: string }[];
};

/** The process after a change, in a few lines (`--json` prints the whole result). */
export function developmentLines(b: Record<string, unknown>): string[] {
  const p = b["process"] as DevelopmentProcess | undefined;
  if (p === undefined) return [];
  const step = currentStep(p);
  return [
    `enabled     ${p.enabled ? "yes" : "no"}`,
    `phase       ${PHASE_TITLES[p.currentPhase]}`,
    ...(step === null ? [] : [`step        ${step.title}: ${stepStatus(p, step)}`]),
  ];
}

/** Every op the command line can send, from the words after `<project_id>`; null for `show`/`modules`. */
export function developmentOp(words: readonly string[]): Record<string, unknown> | null {
  const [verb, ...args] = words;
  const count = (n: number | readonly number[]) => {
    if (!(typeof n === "number" ? [n] : n).includes(args.length)) throw new UsageError(`usage:\n${DEVELOPMENT_USAGE}`);
  };
  switch (verb) {
    case "show":
      count(0);
      return null;
    case "modules":
      if (args.length === 0) return null;
      count(1);
      if (!(MODULE_REVIEW_ORDERS as readonly string[]).includes(args[0]!)) throw new UsageError("modules takes parallel or sequential");
      return { kind: "set_module_review_order", order: args[0] };
    case "enable":
    case "disable":
      count(0);
      return { kind: "set_enabled", enabled: verb === "enable" };
    case "phase":
      count(1);
      if (!(DEVELOPMENT_PHASES as readonly string[]).includes(args[0]!)) throw new UsageError(`phase must be one of ${DEVELOPMENT_PHASES.join(", ")}`);
      return { kind: "set_phase", phase: args[0] };
    case "step":
      count(2);
      if (!(STEP_STATUSES as readonly string[]).includes(args[1]!)) throw new UsageError(`step status must be one of ${STEP_STATUSES.join(", ")}`);
      return { kind: "set_step_status", step: args[0], status: args[1] };
    case "link":
      count([2, 3]);
      return { kind: "link", task_key: args[0]!.toUpperCase(), step: args[1]!.toLowerCase() === "none" ? null : args[1], ...(args.length === 3 ? { module: args[2] } : {}) };
    case "unlink":
      count(1);
      return { kind: "unlink", task_key: args[0] };
    case "depends":
      if (args.length < 1) count(1);
      // `depends <task> [<prerequisite>...]` replaces the list; none clears it.
      return { kind: "set_dependencies", task_key: args[0]!.toUpperCase(), prerequisites: args.slice(1).map((k) => k.toUpperCase()) };
    case "guidelines":
      count(1);
      if (args[0] !== "on" && args[0] !== "off") throw new UsageError("guidelines takes on or off");
      return { kind: "set_planning_guidelines", enabled: args[0] === "on" };
    case "artifact":
      count(2);
      return { kind: "set_artifact_name", artifact: args[0], file: args[1]!.toLowerCase() === "default" ? null : args[1] };
    case "module":
      count([2, 3]);
      if (args[0] !== "add") throw new UsageError("module takes add <name> [file]");
      return { kind: "add_module", name: args[1], ...(args.length === 3 ? { file: args[2] } : {}) };
    default:
      throw new UsageError(`unknown development command ${verb ?? "(none)"}\n${DEVELOPMENT_USAGE}`);
  }
}

export async function developmentCommand(projectId: string | undefined, argv: string[], io: Io, deps: WorkspaceDeps): Promise<ExitCode> {
  if (projectId === undefined || projectId.startsWith("-")) throw new UsageError(`development needs a project_id\n${DEVELOPMENT_USAGE}`);
  const args = deps.parse(argv, { value: [...deps.mutationFlags] });
  if (args.rest.length) throw new UsageError("development does not take a child command after --");
  const op = developmentOp(args.positionals);
  const endpoint = deps.endpointOf(args);
  const read = () => deps.query(endpoint, io, (c) => c.call("development.get", { project_id: projectId }) as Promise<GetBody>);
  const name = (b: GetBody) => b.project_name ?? projectId;
  if (op === null) {
    const got = await read();
    if (typeof got === "number") return got;
    if (args.positionals[0] === "show") {
      if (got.process === null) {
        io.err(`${name(got)} has no development process. Enable it in the Project tab or Settings.\n`);
        return EXIT.refused;
      }
      io.out(encodeDevelopmentProcess(got.process));
      return EXIT.ok;
    }
    // Read-only: the module folder the Project tab shows (Focus Queue's DevelopmentModuleFolderListing).
    const listing = {
      folder: got.module_folder ?? "",
      files: got.module_files.map((f) => ({ file: f.file, path: f.path, location: f.location, ...(f.module_id === undefined ? {} : { moduleID: f.module_id }), title: f.title, ...(f.tracked_as === undefined ? {} : { trackedAs: f.tracked_as }) })),
    };
    io.out(`${JSON.stringify(listing, null, 2)}\n`);
    return EXIT.ok;
  }
  if (op["kind"] === "set_artifact_name" || op["kind"] === "add_module") {
    const got = await read();
    if (typeof got === "number") return got;
    if (!usesPlanningGuidelines(got.process)) {
      io.err(`Planning guidelines are off for ${name(got)}. Turn them on with \`kairos development ${projectId} guidelines on\` or in Settings (experimental).\n`);
      return EXIT.refused;
    }
  }
  const result = await runMutation("development.mutate", { project_id: projectId, op }, deps.runOptions(args, endpoint));
  return printResult(io, result, args.has("json"), developmentLines);
}
