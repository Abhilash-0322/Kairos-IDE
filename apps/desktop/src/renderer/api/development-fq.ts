// KAI-110 lane 5: typed wrappers for Import from Focus Queue (development.fq_projects and
// development.import_fq, development-fq.schema.json; master plan C2). The Process view shows its
// "Import from Focus Queue" entry only when listFqProjects answers a project, and starts an import
// only behind a confirm: Kairos reads Focus Queue nowhere else. Mint the command_id once per user
// action (M15 section 6.5) so runCommand in ../commands.ts can retry with the same id. A live
// import needs a passing rehearsal of the same Focus Queue input within 24 hours (rehearse first),
// or a skip reason; refusals arrive as E_REFUSED with details.code process_off, rehearsal_required
// or malformed_file. The answer names both backups, the quarantine and the report path.
import type { DevelopmentFqProjectsResponse, DevelopmentImportFqResponse } from "@kairos/ksp/ksp";
import type { KairosBridge } from "../bridge.js";

export type { DevelopmentFqProjectsResponse, DevelopmentImportFqResponse };

/** E_REFUSED detail codes development.import_fq answers. */
export const FQ_IMPORT_REFUSAL_CODES = ["process_off", "rehearsal_required", "malformed_file"] as const;

export interface ImportFqOptions {
  /** The Kairos project to import into; absent reuses the one with Focus Queue's repository, else creates one. */
  projectId?: string;
  /** Run the whole import on copies; live state stays untouched. */
  rehearse?: boolean;
  /** Why a live import goes ahead without a passing rehearsal. */
  skipRehearsal?: string;
}

export function importFqBody(commandId: string, fqProjectId: string, options: ImportFqOptions = {}): Record<string, unknown> {
  return {
    command_id: commandId,
    fq_project_id: fqProjectId,
    ...(options.projectId === undefined ? {} : { project_id: options.projectId }),
    ...(options.rehearse === true ? { rehearse: true } : {}),
    ...(options.skipRehearsal === undefined ? {} : { skip_rehearsal: options.skipRehearsal }),
  };
}

/** Focus Queue projects whose development process is on. */
export async function listFqProjects(bridge: KairosBridge): Promise<DevelopmentFqProjectsResponse> {
  return (await bridge.ksp.call("development.fq_projects", {})) as DevelopmentFqProjectsResponse;
}

/** One receipted import (or rehearsal) of a Focus Queue project's development process. */
export async function importFq(bridge: KairosBridge, commandId: string, fqProjectId: string, options: ImportFqOptions = {}): Promise<DevelopmentImportFqResponse> {
  return (await bridge.ksp.call("development.import_fq", importFqBody(commandId, fqProjectId, options))) as DevelopmentImportFqResponse;
}
