// KAI-115: the library viewer's pure model (M18 artifact viewer, docs/modules/m7-library.md
// section 9). Artifacts group by kind in a fixed order, newest first inside a group; anything
// whose stored bytes do not match its hash is flagged; previews pick a mode from the media type.
// Resources belong to the project (migration 0018): a listing splits into sections by where each
// lives, the view's modules first, then project-wide, then other modules a task committed to.
import type { Artifact, ArtifactKind, LibraryListing } from "../api/library.js";

export const KIND_ORDER: readonly ArtifactKind[] = ["document", "prototype", "evidence", "report", "other"];
export const KIND_LABELS: Readonly<Record<ArtifactKind, string>> = {
  document: "Documents",
  prototype: "Prototypes",
  evidence: "Evidence",
  report: "Reports",
  other: "Other",
};

export type ArtifactGroup = { kind: ArtifactKind; label: string; items: Artifact[] };

export function groupArtifacts(artifacts: readonly Artifact[]): ArtifactGroup[] {
  const groups: ArtifactGroup[] = [];
  for (const kind of KIND_ORDER) {
    const items = artifacts.filter((a) => a.kind === kind).sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.relative_path.localeCompare(b.relative_path)));
    if (items.length > 0) groups.push({ kind, label: KIND_LABELS[kind], items });
  }
  return groups;
}

export type ScopeSection = { key: string; label: string; moduleId: string | null; items: Artifact[] };

const byKindThenNewest = (a: Artifact, b: Artifact) =>
  KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.relative_path.localeCompare(b.relative_path));

/**
 * The listing by where each resource lives: the view's modules (in listing order, named from
 * their design file when there is one), then project-wide, then any other module, by ID. Empty
 * sections are left out. Inside a section, kinds go in KIND_ORDER, newest first.
 */
export function scopeSections(listing: Pick<LibraryListing, "artifacts" | "modules" | "design_docs">): ScopeSection[] {
  const names = new Map(listing.design_docs.map((d) => [d.module_id, d.name]));
  const others = [...new Set(listing.artifacts.map((a) => a.module_id).filter((m): m is string => m !== null && !listing.modules.includes(m)))].sort();
  const order: (string | null)[] = [...listing.modules, null, ...others];
  const sections: ScopeSection[] = [];
  for (const moduleId of order) {
    const items = listing.artifacts.filter((a) => a.module_id === moduleId).sort(byKindThenNewest);
    if (items.length === 0) continue;
    const label = moduleId === null ? "Project-wide" : `Module ${moduleId}${names.has(moduleId) ? ` · ${names.get(moduleId)}` : ""}`;
    sections.push({ key: moduleId ?? "project", label, moduleId, items });
  }
  return sections;
}

/** "m7" or "project", for a chip. */
export const scopeLabel = (item: { module_id: string | null }): string => item.module_id ?? "project";

/** A flagged artifact renders with a warning and is never previewed (M18: hash mismatches render flagged). */
export function flagOf(artifact: Pick<Artifact, "verification">): string | null {
  if (artifact.verification === "mismatch") return "Hash mismatch: the stored bytes changed";
  if (artifact.verification === "missing") return "Missing: the stored bytes are gone";
  return null;
}

export type PreviewMode = "markdown" | "image" | "html" | "text" | "none";

export function previewMode(mediaType: string): PreviewMode {
  if (mediaType === "text/markdown") return "markdown";
  if (mediaType === "image/svg+xml") return "text";
  if (mediaType.startsWith("image/")) return "image";
  if (mediaType === "text/html") return "html";
  if (mediaType.startsWith("text/") || mediaType === "application/json" || mediaType === "application/x-ndjson" || mediaType === "application/xml" || mediaType === "application/yaml") return "text";
  return "none";
}

export const shortHash = (hash: string): string => hash.slice(0, 12);

export function provenance(artifact: Pick<Artifact, "producer_kind" | "producer_id" | "created_at">): string {
  const who = artifact.producer_kind === "agent" ? `agent ${artifact.producer_id?.slice(0, 8) ?? ""}`.trim() : artifact.producer_kind;
  return `${who}, ${artifact.created_at.replace("T", " ").replace(/\.\d{3}Z$/, " UTC")}`;
}

export const RETENTION_HINTS: Readonly<Record<Artifact["retention_class"], string>> = {
  pinned: "Pinned: kept until you delete it",
  task: "Task: kept 90 days after the task closes",
  cache: "Cache: kept 14 days or to a size cap",
};
