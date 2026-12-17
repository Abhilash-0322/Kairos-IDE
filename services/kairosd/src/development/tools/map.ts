// KAI-110 lane 2: writes `<support>/projects/<id>/project-map.html`, ported from Focus Queue's
// ProjectMapGenerator (build, write). The model and HTML come from @kairos/domain/development;
// this reads the plan, the project folder, module files, and Kairos's task and agent rows.
// A rebuild that only moves the "generated" time leaves the file alone (an open map reloads on
// every change).
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentView } from "@kairos/domain";
import {
  buildProjectMap,
  fileNameForArtifact,
  parsePlanOutline,
  planningDocuments,
  PROJECT_MAP_FILE,
  renderProjectMap,
  withoutMapStamp,
  type DevelopmentModuleFileInfo,
  type DevelopmentProcess,
  type DevelopmentTicket,
  type MapAgent,
  type MapModuleFile,
  type ProjectMap,
} from "@kairos/domain/development";
import { projectFileExists, readText, regularFile, writeAtomic } from "./files.js";

/** A Kairos agent as the map shows it: a live runtime is working, anything else idle. */
export function mapAgent(agent: AgentView): MapAgent {
  return {
    title: agent.title ?? agent.provider,
    provider: agent.provider,
    status: agent.runtime !== null ? "working" : "idle",
    attention: null,
    summary: (agent.activity ?? agent.description ?? "").slice(0, 240),
  };
}

/** Lane 1's discovered module files, as the map's Planning cards need them. */
export const mapModuleFile = (file: DevelopmentModuleFileInfo, displayTitle: string): MapModuleFile => ({
  fileName: file.file, displayTitle, oneLine: file.one_line, url: pathToFileURL(file.path).href, moduleID: file.module_id ?? null,
});

function regularNames(directory: string): string[] {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  return names.filter((name) => {
    try {
      return statSync(join(directory, name)).isFile();
    } catch {
      return false;
    }
  }).sort();
}

export interface MapInput {
  projectId: string;
  projectName: string;
  projectDir: string;
  process: DevelopmentProcess;
  tickets: readonly DevelopmentTicket[];
  agents: Readonly<Record<string, MapAgent[]>>;
  moduleFiles: readonly MapModuleFile[];
  now: number;
}

/** The map model (ProjectMapGenerator.build) for an enabled process. */
export function buildMap(input: MapInput): ProjectMap {
  const { process, projectDir } = input;
  const planName = fileNameForArtifact(process, "devplan.md");
  const planText = projectFileExists(projectDir, planName) ? readText(join(projectDir, planName)) : null;
  const outline = planText === null ? null : parsePlanOutline(planText);
  const documents = planningDocuments(process, input.moduleFiles, (name) => projectFileExists(projectDir, name),
    { root: regularNames(projectDir), archive: regularNames(join(projectDir, "archive")) });
  return buildProjectMap({
    projectID: input.projectId, projectName: input.projectName, process,
    tickets: input.tickets.map((t) => ({ id: t.id, title: t.title, status: t.status, isOpen: t.isOpen })),
    outline, planFile: outline === null ? null : (planName.split("/").pop() ?? planName), agents: input.agents,
    moduleIDs: input.moduleFiles.map((f) => f.moduleID).filter((id): id is string => id !== null),
    documents, now: input.now,
  });
}

export interface MapWriteResult {
  path: string;
  /** Tasks on the map (module copies excluded), ghosts, documents, edges: `development <project> map`'s summary. */
  tasks: number;
  ghosts: number;
  documents: number;
  edges: number;
  written: boolean;
}

/** Renders and writes the map (owner-only), skipping a stamp-only change. */
export function writeMap(projectDir: string, map: ProjectMap): MapWriteResult {
  const path = regularFile(projectDir, PROJECT_MAP_FILE);
  const html = renderProjectMap(map);
  const existing = readText(path);
  const written = existing === null || withoutMapStamp(existing) !== withoutMapStamp(html);
  if (written) writeAtomic(path, html, 0o600);
  return {
    path,
    tasks: map.nodes.filter((n) => n.kind === "task" && (n.ref ?? null) === null).length,
    ghosts: map.nodes.filter((n) => n.kind === "ghost").length,
    documents: map.nodes.filter((n) => n.kind === "file").length,
    edges: map.edges.length,
    written,
  };
}
