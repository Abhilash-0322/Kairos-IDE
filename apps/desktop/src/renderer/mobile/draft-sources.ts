// View-model shapes for the draft mobile screens whose desktop viewers do not
// exist yet (parity.ts rows with status "draft"). Each shape follows the
// master plan section for its module, so the real KSP-backed source can fill
// the same props. When a desktop viewer lands, it should consume these shapes
// too, or this file changes with it (developer guide "Mobile parity").
import type { LibraryListing } from "../api/library.js";

/** M17: one node of the owning workspace's file tree. */
export type FileNode = { name: string; path: string; kind: "dir" | "file"; sizeBytes?: number; children?: FileNode[] };

/** M17 file limits: <= 2 MiB full editor, 2-16 MiB plain, above that or binary read-only windowed. */
export type FileContent = { path: string; language: string; revision: string; sizeBytes: number; text: string; dirtyDraft: boolean };

/** M18: an authored plan rendered from Markdown, with a source toggle. */
export type PlanDoc = { title: string; path: string; markdown: string };

/** M18: evidence leads with the task's data.md, then files and links in recorded order. */
export type EvidenceItem = { label: string; path: string; kind: "data" | "file" | "link"; sizeBytes?: number; sha256?: string; hashMismatch?: boolean };

/** M19: one canvas session (tasks/<TASK-ID>/canvas/<key>.json). */
export type CanvasSession = { key: string; title: string; path: string; state: "open" | "awaiting" | "typing" | "ended"; updatedAt: string; html: string };

export type DraftData = {
  taskTitle: string;
  files: FileNode;
  fileContents: Record<string, FileContent>;
  plans: PlanDoc[];
  evidence: EvidenceItem[];
  /** KAI-115: the M7 library listing the Plans screen shows without a live task. */
  library: LibraryListing;
  canvases: CanvasSession[];
};
