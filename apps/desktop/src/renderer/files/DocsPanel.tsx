// KAI-241 (the maintainer, 2026-12-16): Review's Docs tab for a project: its project files (the central
// plan, data.md, the PRD, the technical design) above the repository's documentation (a docs folder
// and the root's Markdown files). Both are the file tree, so a click opens the document beside it.
import type { FileEntry } from "../api/files.js";
import type { KairosBridge } from "../bridge.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { isMarkdownPath } from "../workbench/panels.js";
import { DataFullNotice } from "../viewers/DataFullNotice.js";
import { FileTreePanel } from "./FileTreePanel.js";

export type DocsPanelProps = { bridge: KairosBridge; projectId: string; intents: WorkbenchIntents; visible?: boolean };

/** What of a repository's root counts as documentation. */
export function isDocsEntry(entry: Pick<FileEntry, "name" | "kind">): boolean {
  if (entry.kind === "dir") return /^(docs?|documentation)$/i.test(entry.name);
  return isMarkdownPath(entry.name);
}

export function DocsPanel({ bridge, projectId, intents, visible = true }: DocsPanelProps) {
  return (
    <div className="files-docs">
      <DataFullNotice bridge={bridge} root={{ kind: "project", project_id: projectId }} visible={visible} />{/* KAI-240 */}
      <FileTreePanel bridge={bridge} root={{ kind: "project", project_id: projectId }} intents={intents} visible={visible} title="Project files" />
      <FileTreePanel bridge={bridge} root={{ kind: "repository", project_id: projectId }} intents={intents} visible={visible} title="Repository docs" rootFilter={isDocsEntry} initialExpanded={["docs"]} />
    </div>
  );
}
