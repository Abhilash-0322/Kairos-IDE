// Draft mobile file browsing for M17. The phone has no live file tree yet (file.list is not a
// remote call); when it gets one, feed FileBrowser the same FileNode and FileContent shapes
// (draft-sources.ts) and flip parity.ts. The phone is read-only: edits stay on the desktop's
// draft and conflict flow. KAI-186: the Files tab became Review (ReviewScreen.tsx), which shows
// the selected task's changes first and this browser below them.
import { useState } from "react";
import { MarkdownView } from "../viewers/MarkdownView.js";
import type { FileContent, FileNode } from "./draft-sources.js";
import { DraftBanner, Empty, formatBytes } from "./common.js";

const MIB = 1024 * 1024;

/** The M17 file-limit class, so the phone states what the desktop editor would do. */
export function sizeClass(bytes: number): string {
  if (bytes <= 2 * MIB) return "full editor on desktop";
  if (bytes <= 16 * MIB) return "plain editing on desktop";
  return "read-only windowed viewer";
}

/** Markdown files open rendered, as the desktop document viewer shows them (M18), with a Source toggle. */
export function isMarkdownFile(file: Pick<FileContent, "path" | "language">): boolean {
  return file.language.toLowerCase() === "markdown" || /\.(md|markdown)$/i.test(file.path);
}

export function FileViewer(props: { file: FileContent; onBack: () => void; onOpen: (path: string) => void }) {
  const { file } = props;
  const markdown = isMarkdownFile(file);
  const [source, setSource] = useState(false);
  const lines = file.text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const body = markdown && !source
    ? <div className="m-md m-file-md"><MarkdownView source={file.text} documentPath={file.path} onOpenDocument={props.onOpen} /></div>
    : <pre className="m-code">{lines.map((line, i) => <div key={i}><span className="ln">{i + 1}</span>{line}</div>)}</pre>;
  return (
    <div className="m-screen m-file">
      <button className="m-back" onClick={props.onBack}>‹ Review</button>
      <div className="m-file-head">
        <div className="m-file-name">{file.path}</div>
        <div className="muted">{file.language} · {formatBytes(file.sizeBytes)} · rev {file.revision} · {sizeClass(file.sizeBytes)}</div>
        {file.dirtyDraft ? <div className="m-pill warn">Unsaved desktop draft</div> : null}
        {markdown ? <button className="m-small m-file-toggle" onClick={() => setSource((v) => !v)}>{source ? "Rendered" : "Source"}</button> : null}
      </div>
      {body}
    </div>
  );
}

/** The folder list; ReviewScreen owns which file is open, so the viewer can take the whole screen. */
export function FileBrowser(props: { root: FileNode; onOpen: (path: string) => void; missing: string | null }) {
  const [stack, setStack] = useState<FileNode[]>([props.root]);
  const dir = stack[stack.length - 1] ?? props.root;
  const children = [...(dir.children ?? [])].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
  return (
    <section className="m-review-files" aria-label="Files">
      <h3 className="m-ev-heading">Files</h3>
      <DraftBanner tab="review" />
      <nav className="m-crumbs" aria-label="Path">
        {stack.map((node, i) => (
          <button key={node.path || "/"} onClick={() => setStack(stack.slice(0, i + 1))} disabled={i === stack.length - 1}>{node.name}</button>
        ))}
      </nav>
      {props.missing !== null ? <div className="banner">No content loaded for {props.missing}.</div> : null}
      {children.length === 0 ? <Empty>This folder is empty.</Empty> : null}
      <ul className="m-list">
        {children.map((node) => (
          <li key={node.path}>
            <button onClick={() => (node.kind === "dir" ? setStack([...stack, node]) : props.onOpen(node.path))}>
              <span className={`m-list-icon ${node.kind}`} aria-hidden="true" />
              <span className="m-list-main">{node.name}</span>
              <span className="muted">{node.kind === "file" ? formatBytes(node.sizeBytes) : ""}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
