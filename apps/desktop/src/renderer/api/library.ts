// KAI-115: typed wrappers for the M7 library rows (docs/modules/m7-library.md section 5). The
// desktop reads with verify so hash mismatches render flagged (M18), reads content in the
// 128 KiB chunks library.get returns, and exports with a fresh command_id. Resources belong to a
// project and optionally a module (migration 0018); a target is a task's view or a project.
import type { KairosBridge } from "../bridge.js";
import { uuidv7 } from "../uuid.js";

export type Verification = "ok" | "mismatch" | "missing";
export type ArtifactKind = "document" | "evidence" | "prototype" | "report" | "other";
export type Artifact = {
  id: string;
  project_id: string;
  /** null for a project-wide resource. */
  module_id: string | null;
  /** Provenance: the task that committed it. */
  origin_task_id: string | null;
  workspace_id: string | null;
  kind: ArtifactKind;
  relative_path: string;
  hash: string;
  size: number;
  media_type: string;
  retention_class: "pinned" | "task" | "cache";
  redaction: "clean" | "redacted";
  producer_kind: "agent" | "user" | "system";
  producer_id: string | null;
  label: string | null;
  doc_role: string | null;
  supersedes: string | null;
  created_at: string;
  head: boolean;
  verification?: Verification;
};
export type LibraryLink = {
  id: string;
  project_id: string;
  module_id: string | null;
  origin_task_id: string | null;
  target_kind: "url" | "file";
  target: string;
  label: string;
  link_type: string;
  position: number;
  created_at: string;
  removed_at: string | null;
};
/** A module design file a task's view draws from; `location` and `relative_path` open it as a document. */
export type DesignDoc = { module_id: string; name: string; path: string; location: "repository" | "project"; relative_path: string };
export type LibraryListing = {
  project: { project_id: string; name: string };
  /** The task whose view this is; null for a project listing. */
  task: { task_id: string; key: string; title: string } | null;
  /** A one-module project listing names its module (null: project-wide only). */
  module_id?: string | null;
  /** The modules the view draws from. */
  modules: string[];
  design_docs: DesignDoc[];
  artifacts: Artifact[];
  links: LibraryLink[];
};
export type ValidationReport = { ok: boolean; format: string | null; version: number | null; project_id: string | null; scope: "project" | "module" | "task" | null; task_id: string | null; files: number; errors: { code: string; path?: string; message: string }[] };

/** What a read or export covers: a task's view, or a project (one module, or null for project-wide only). */
export type LibraryTarget = { taskId: string } | { projectId: string; moduleId?: string | null };

const targetBody = (target: LibraryTarget): Record<string, unknown> =>
  "taskId" in target ? { task_id: target.taskId } : { project_id: target.projectId, ...(target.moduleId === undefined ? {} : { module_id: target.moduleId }) };
export type ExportResult = {
  bundle: { path: string; manifest_sha256: string; files: number; bytes: number; excluded: { source: string; reason: string; rules?: string[] }[] };
  validation: ValidationReport;
};

/** The most a preview reads (eight 128 KiB chunks); larger artifacts show metadata only. */
export const PREVIEW_MAX_BYTES = 1024 * 1024;

export async function listLibrary(bridge: KairosBridge, target: LibraryTarget, options: { verify?: boolean; history?: boolean } = {}): Promise<LibraryListing> {
  return (await bridge.ksp.call("library.list", {
    ...targetBody(target),
    ...(options.verify ? { verify: true } : {}),
    ...(options.history ? { include_history: true } : {}),
  })) as LibraryListing;
}

const decode = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
};

/** The artifact's bytes when it verifies and fits `max`; null bytes otherwise, with the verification. */
export async function readArtifact(bridge: KairosBridge, artifactId: string, max = PREVIEW_MAX_BYTES): Promise<{ artifact: Artifact; verification: Verification; bytes: Uint8Array | null }> {
  const first = (await bridge.ksp.call("library.get", { artifact_id: artifactId, content: false })) as { artifact: Artifact; verification: Verification };
  if (first.verification !== "ok" || first.artifact.size > max) return { ...first, bytes: null };
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (;;) {
    const page = (await bridge.ksp.call("library.get", { artifact_id: artifactId, content: true, offset })) as { verification: Verification; content_base64?: string; content_truncated?: boolean };
    if (page.verification !== "ok" || page.content_base64 === undefined) return { artifact: first.artifact, verification: page.verification, bytes: null };
    const chunk = decode(page.content_base64);
    parts.push(chunk);
    offset += chunk.byteLength;
    if (page.content_truncated !== true || chunk.byteLength === 0) break;
  }
  const bytes = new Uint8Array(offset);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return { artifact: first.artifact, verification: "ok", bytes };
}

export async function exportLibrary(bridge: KairosBridge, target: LibraryTarget): Promise<ExportResult> {
  return (await bridge.ksp.call("library.export", { command_id: uuidv7(), ...targetBody(target) })) as ExportResult;
}
