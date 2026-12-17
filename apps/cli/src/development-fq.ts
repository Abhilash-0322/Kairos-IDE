// KAI-110 lane 5: `kairos development fq-projects` and `kairos development import-fq`, the explicit
// "Import from Focus Queue" (master plan C2, narrowed to development-process staging). fq-projects
// lists the Focus Queue projects whose development process is on (development.fq_projects).
// import-fq is one journaled, receipted development.import_fq: `--rehearse` runs it on copies and
// leaves live state untouched; a live run needs a passing rehearsal of the same Focus Queue input
// within 24 hours, or `--skip-rehearsal "<reason>"`.
import { PHASE_TITLES, type DevelopmentPhase } from "@kairos/domain/development";
import { UsageError } from "./args.js";
import { EXIT, type ExitCode } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { runMutation } from "./runner.js";
import type { WorkspaceDeps } from "./workspace.js";

export const DEVELOPMENT_FQ_USAGE = `  kairos development fq-projects
  kairos development import-fq <fq-project-id> [--project <project_id>] [--rehearse] [--skip-rehearsal <reason>]`;

export const DEVELOPMENT_FQ_VERBS = new Set(["fq-projects", "import-fq"]);

type FqProject = { fq_project_id: string; name: string; task_prefix: string; repository_path: string; phase: DevelopmentPhase; links: number; modules: number };

/** The import's result in a few lines (`--json` prints all of it). */
export function importFqLines(b: Record<string, unknown>): string[] {
  const counts = b["imported"] as Record<string, number> | undefined;
  if (counts === undefined) return [];
  const quarantine = (b["quarantine"] as unknown[] | undefined) ?? [];
  const contracts = (b["contracts"] as { role: string; state: string }[] | undefined) ?? [];
  const backups = b["backups"] as { database: string; project_folder: string | null } | null;
  const kept = (b["kept"] as string[] | undefined) ?? [];
  return [
    `mode        ${b["rehearsal"] === true ? "rehearsal (copies; live state untouched)" : "live"}`,
    `project     ${String(b["project_name"])} ${String(b["project_id"])}${b["project_created"] === true ? " (created)" : ""}`,
    `tasks       ${counts["tasks_created"]} created, ${counts["tasks_updated"]} updated, ${counts["tasks_unchanged"]} unchanged`,
    `process     ${counts["steps"]} steps, ${counts["links"]} links, ${counts["dependencies"]} dependencies, ${counts["modules"]} modules, ${counts["contracts"]} contracts`,
    `documents   ${counts["documents_copied"]} copied, ${counts["documents_unchanged"]} unchanged, ${kept.length} Kairos files kept as backups`,
    `concept     ${counts["concept_prompts"]} prompts recorded`,
    ...contracts.map((c) => `contract    ${c.role}: ${c.state}`),
    `quarantine  ${quarantine.length} record${quarantine.length === 1 ? "" : "s"} not imported as they are (see the report)`,
    ...(backups === null ? [] : [`backup      ${backups.database}`, ...(backups.project_folder === null ? [] : [`backup      ${backups.project_folder}`])]),
    `report      ${String(b["report_path"])}`,
  ];
}

export async function developmentFqCommand(verb: string, argv: string[], io: Io, deps: WorkspaceDeps): Promise<ExitCode> {
  if (verb === "fq-projects") {
    const args = deps.parse(argv, {});
    if (args.positionals.length > 0 || args.rest.length > 0) throw new UsageError(`usage:\n${DEVELOPMENT_FQ_USAGE}`);
    const body = await deps.query(deps.endpointOf(args), io, (c) => c.call("development.fq_projects", {}) as Promise<{ projects: FqProject[] }>);
    if (typeof body === "number") return body;
    if (args.has("json")) io.out(`${JSON.stringify(body)}\n`);
    else if (body.projects.length === 0) io.out("No Focus Queue project has its development process on.\n");
    else {
      io.out(`${body.projects.map((p) => `${p.fq_project_id}  ${p.name} (${p.task_prefix || "no prefix"})  ${PHASE_TITLES[p.phase] ?? p.phase}  ${p.links} links  ${p.modules} modules  ${p.repository_path || "no repository"}`).join("\n")}\n`);
    }
    return EXIT.ok;
  }
  const args = deps.parse(argv, { value: [...deps.mutationFlags, "project", "skip-rehearsal"], boolean: ["rehearse"] });
  if (args.rest.length > 0) throw new UsageError("import-fq does not take a child command after --");
  if (args.positionals.length !== 1) throw new UsageError(`import-fq needs one Focus Queue project id\n${DEVELOPMENT_FQ_USAGE}`);
  if (args.has("rehearse") && args.has("skip-rehearsal")) throw new UsageError("--rehearse and --skip-rehearsal do not go together");
  const reason = args.value("skip-rehearsal");
  if (reason !== undefined && reason.trim() === "") throw new UsageError("--skip-rehearsal needs a reason");
  const body = {
    fq_project_id: args.positionals[0]!,
    ...(args.has("project") ? { project_id: args.value("project") } : {}),
    ...(args.has("rehearse") ? { rehearse: true } : {}),
    ...(reason === undefined ? {} : { skip_rehearsal: reason }),
  };
  const result = await runMutation("development.import_fq", body, deps.runOptions(args, deps.endpointOf(args)));
  return printResult(io, result, args.has("json"), importFqLines);
}
