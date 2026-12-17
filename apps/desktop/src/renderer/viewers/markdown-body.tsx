// M18 Markdown body (KAI-091 Lane 4), the markdown kind's Rendered and Source views since KAI-122
// lane H moved it out of DocumentPanel.tsx for the view registry.
import type { FileRead } from "../api/files.js";
import { MarkdownView } from "./MarkdownView.js";
import type { FileViewProps } from "./view-registry.js";

/**
 * Above this size a document opens as source text. Rendering stays linear
 * (md-parser.ts), but a multi-megabyte DOM still stalls the window that hosts
 * the agent terminals.
 */
export const RENDER_LIMIT_CHARS = 512 * 1024;

/** Pure view of a read result, also used by the static preview. */
export function DocumentBody(props: { read: FileRead; path: string; view: "rendered" | "source"; onOpenDocument?: (path: string) => void }) {
  const { read } = props;
  if (read.tier === "binary" || read.text === null) {
    return <div className="viewer-doc-notice">This file is binary or not UTF-8 ({read.bytes} bytes). Open it in the editor to inspect it.</div>;
  }
  const tooLarge = read.text.length > RENDER_LIMIT_CHARS;
  return (
    <>
      {tooLarge && props.view === "rendered" ? <div className="viewer-doc-notice">This document is too large to render ({read.text.length} characters); it is shown as source.</div> : null}
      {read.truncated ? <div className="viewer-doc-notice">Showing the first part of a large file ({read.bytes} bytes on disk).</div> : null}
      {props.view === "source" || read.tier === "viewer" || tooLarge
        ? <pre className="viewer-doc-source">{read.text}</pre>
        : <MarkdownView source={read.text} documentPath={props.path} {...(props.onOpenDocument !== undefined ? { onOpenDocument: props.onOpenDocument } : {})} />}
    </>
  );
}

export function MarkdownRenderedView(props: FileViewProps) {
  return <DocumentBody read={props.read} path={props.path} view="rendered" {...(props.onOpenDocument !== undefined ? { onOpenDocument: props.onOpenDocument } : {})} />;
}

export function MarkdownSourceView(props: FileViewProps) {
  return <DocumentBody read={props.read} path={props.path} view="source" />;
}
