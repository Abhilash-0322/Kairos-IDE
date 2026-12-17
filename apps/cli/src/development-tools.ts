// KAI-110 lane 2: `kairos development <project_id> sync|map` and `kairos contract show|propose|generate`,
// ported from focus-queue-session's development and contract commands. sync, map, and generate are
// journaled, receipted mutations. `contract show` prints what that role's agents receive (the same
// injection kairosd adds to a launch). `contract propose` stores <role file>.draft.md in the project
// folder through file.save; only the owner signs it off, in the desktop app.
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONTRACT_ROLE_INFO, contractInjection, type AgentContractRole, type DevelopmentProcess } from "@kairos/domain/development";
import { type Parsed, UsageError } from "./args.js";
import type { Connection } from "./connect.js";
import type { Endpoint } from "./endpoint.js";
import { EXIT, type ExitCode } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { runMutation, type RunOptions } from "./runner.js";

export const DEVELOPMENT_TOOLS_USAGE = `  kairos development <project_id> sync     run the development steward now (experimental)
  kairos development <project_id> map      rebuild <support>/projects/<id>/project-map.html
  kairos contract show <project_id> engineering|orchestrator
  kairos contract propose <project_id> engineering|orchestrator <file.md>
  kairos contract generate <project_id>`;

export interface DevelopmentDeps {
  parse(argv: string[], extra: { value?: readonly string[]; boolean?: readonly string[]; repeat?: readonly string[] }): Parsed;
  endpointOf(args: Parsed): Endpoint;
  runOptions(args: Parsed, endpoint: Endpoint): RunOptions;
  query<T>(endpoint: Endpoint, io: Io, work: (c: Connection) => Promise<T>): Promise<T | ExitCode>;
  mutationFlags: readonly string[];
}

/** A model turn may take minutes: without --timeout-ms, wait up to the CLI's limit. */
const LONG_TIMEOUT_MS = 600_000;
/** Focus Queue's limit for a proposed contract file. */
const PROPOSE_MAX_BYTES = 64_000;

type Contract = { role: string; file: string; draft_file: string; has_draft: boolean; state: string; lint: { text: string }[] };

function roleOf(value: string | undefined): AgentContractRole {
  switch (value?.toLowerCase()) {
    case "engineering": case "engineer": case "coding": return "engineering";
    case "orchestrator": case "orchestration": return "orchestrator";
    default: throw new UsageError("role must be engineering or orchestrator");
  }
}

/** The project's name for Focus Queue's messages, paging project.list. */
async function projectName(c: Connection, projectId: string): Promise<string> {
  let cursor: unknown = null;
  do {
    const page = await c.call("project.list", { limit: 500, cursor });
    const found = (page["projects"] as { project_id: string; name: string }[]).find((p) => p.project_id === projectId);
    if (found !== undefined) return found.name;
    cursor = page["next_cursor"];
  } while (cursor !== null && cursor !== undefined);
  return projectId;
}

const contractRows = (contracts: Contract[]) => contracts.map((c) => `${c.role.padEnd(12)}${c.state}${c.has_draft ? "  draft waiting" : ""}  ${c.file}`);

/** Result lines for development mutations (also `kairos retry`). */
export function developmentToolsLines(type: string, b: Record<string, unknown>): string[] {
  if (type === "development.sync") {
    const steward = (b["steward"] ?? {}) as Record<string, unknown>;
    return [
      `ran         ${String(steward["ranAt"])}${typeof steward["model"] === "string" ? ` by ${steward["model"]}` : ""}`,
      ...(typeof steward["error"] === "string" ? [`error       ${steward["error"]}`] : []),
      ...(typeof steward["summary"] === "string" ? [`summary     ${steward["summary"]}`] : []),
    ];
  }
  if (type === "development.map") {
    return [
      `${b["written"] === false ? "unchanged" : "written"}     ${String(b["path"])}`,
      `tasks ${String(b["tasks"])}, ghosts ${String(b["ghosts"])}, documents ${String(b["documents"] ?? 0)}, edges ${String(b["edges"])}`,
    ];
  }
  const lines = contractRows((b["contracts"] ?? []) as Contract[]);
  if (type === "development.contract_generate") {
    lines.push(...((b["files"] ?? []) as string[]).map((f) => `wrote       ${f}`), `review      ${String(b["review_file"])}`, `model       ${String(b["model"])}`);
    for (const c of (b["contracts"] ?? []) as Contract[]) lines.push(`lint        ${c.role}: ${c.lint.length} warning${c.lint.length === 1 ? "" : "s"}`);
  }
  return lines;
}

function mutation(type: string, body: Record<string, unknown>, args: Parsed, io: Io, deps: DevelopmentDeps, long: boolean): Promise<ExitCode> {
  const endpoint = deps.endpointOf(args);
  const options = deps.runOptions(args, endpoint);
  if (long && !args.has("timeout-ms")) options.timeoutMs = LONG_TIMEOUT_MS;
  return runMutation(type, body, options).then((result) => printResult(io, result, args.has("json"), (b) => developmentToolsLines(type, b)));
}

export async function developmentToolsCommand(projectId: string | undefined, verb: string | undefined, argv: string[], io: Io, deps: DevelopmentDeps): Promise<ExitCode> {
  if (projectId === undefined || projectId.startsWith("-")) throw new UsageError("development needs a project_id, then sync or map");
  if (verb !== "sync" && verb !== "map") throw new UsageError(`unknown development command ${verb ?? "(none)"}`);
  const args = deps.parse(argv, { value: deps.mutationFlags });
  if (args.positionals.length || args.rest.length) throw new UsageError(`development ${verb} takes flags only`);
  return mutation(`development.${verb}`, { project_id: projectId }, args, io, deps, verb === "sync");
}

export async function contractCommand(verb: string | undefined, argv: string[], io: Io, deps: DevelopmentDeps): Promise<ExitCode> {
  if (verb === "generate") {
    const args = deps.parse(argv, { value: deps.mutationFlags });
    if (args.positionals.length !== 1 || args.rest.length) throw new UsageError("contract generate needs exactly one project_id");
    return mutation("development.contract_generate", { project_id: args.positionals[0] }, args, io, deps, true);
  }
  if (verb === "show") {
    const args = deps.parse(argv, {});
    if (args.positionals.length !== 2 || args.rest.length) throw new UsageError("contract show needs a project_id and a role");
    const [projectId, roleName] = args.positionals as [string, string];
    const role = roleOf(roleName);
    const out = await deps.query(deps.endpointOf(args), io, async (c) => {
      const [listing, development] = await Promise.all([
        c.call("development.contracts", { project_id: projectId }),
        c.call("development.get", { project_id: projectId }),
      ]);
      return { name: await projectName(c, projectId), listing, development };
    });
    if (typeof out === "number") return out;
    const process = out.development["process"] as DevelopmentProcess | null;
    const directory = String(out.development["project_dir"]);
    const info = CONTRACT_ROLE_INFO[role];
    if (process === null || !process.enabled) {
      io.err(`${out.name} has no development process. Enable it in the Project tab first.\n`);
      return EXIT.refused;
    }
    const state = ((out.listing["contracts"] ?? []) as Contract[]).find((c) => c.role === role)?.state ?? "missing";
    let live: string | null = null;
    try {
      live = readFileSync(join(directory, info.fileName), "utf8");
    } catch {
      live = null;
    }
    const injection = contractInjection(role, directory, process, live);
    if (injection === null || process.contracts[role] === undefined) {
      io.err(`${out.name} has no signed ${role} contract (${info.fileName} is ${state}). The owner signs it off in the Project tab.\n`);
      return EXIT.refused;
    }
    io.out(args.has("json") ? `${JSON.stringify({ role, state, lines: injection.lines, inlined_characters: injection.inlinedCharacters, cli: injection.cli })}\n`
      : `${[...injection.lines, ...(injection.cli === null ? [] : ["Kairos CLI (your signed lines):", injection.cli])].join("\n")}\n`);
    return EXIT.ok;
  }
  if (verb === "propose") {
    const args = deps.parse(argv, { value: deps.mutationFlags });
    if (args.positionals.length !== 3 || args.rest.length) throw new UsageError("contract propose needs a project_id, a role, and a Markdown file");
    const [projectId, roleName, file] = args.positionals as [string, string, string];
    const role = roleOf(roleName);
    const source = resolve(file);
    let text: string | null = null;
    try {
      if (statSync(source).size <= PROPOSE_MAX_BYTES) text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(source));
    } catch {
      text = null;
    }
    if (text === null || text.trim() === "") {
      io.err(`${source} must be a UTF-8 Markdown file under 64 KB.\n`);
      return EXIT.refused;
    }
    const path = CONTRACT_ROLE_INFO[role].draftFileName;
    const root = { kind: "project", project_id: projectId };
    const endpoint = deps.endpointOf(args);
    // file.save is optimistic: it names the draft's current revision, or null when there is none.
    const revision = await deps.query(endpoint, io, async (c): Promise<string | null> => {
      try {
        const current = (await c.call("file.read", { root, path }))["disk_revision"];
        return typeof current === "string" ? current : null;
      } catch (error) {
        if ((error as { error?: { code?: string } }).error?.code === "E_NOT_FOUND") return null;
        throw error;
      }
    });
    if (typeof revision === "number") return revision as ExitCode;
    const saved = await runMutation("file.save", { root, path, text, expected_disk_revision: revision }, deps.runOptions(args, endpoint));
    if (saved.status !== "done" || !saved.response?.ok) return printResult(io, saved, args.has("json"), () => []);
    const listing = await deps.query(endpoint, io, (c) => c.call("development.contracts", { project_id: projectId }));
    if (typeof listing === "number") return listing;
    const contract = ((listing["contracts"] ?? []) as Contract[]).find((c) => c.role === role);
    const lint = (contract?.lint ?? []).map((l) => l.text);
    const draft = contract?.draft_file ?? path;
    if (args.has("json")) io.out(`${JSON.stringify({ draft, role, lint, receipt: saved.receipt })}\n`);
    else io.out([`draft       ${draft}`, `role        ${role}`, ...lint.map((l) => `lint        ${l}`), "The owner signs it off in the Project tab."].join("\n") + "\n");
    return EXIT.ok;
  }
  throw new UsageError(`unknown contract command ${verb ?? "(none)"}`);
}
