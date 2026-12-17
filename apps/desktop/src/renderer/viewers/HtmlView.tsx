// KAI-122 lane H: the HTML kind's Rendered view. The page draws in an iframe with an empty sandbox
// (no scripts, no forms, no popups, an opaque origin: no access to the app, its bridge, or
// storage), from srcdoc, as the canvas panel's fallback stage does (canvas/CanvasPanel.tsx). The
// document also carries its own Content-Security-Policy, so nothing loads from the network even
// where the host page's policy is looser (a dev browser); images inside it show only as data: URLs.
import { useEffect, useState } from "react";
import { readWholeFile } from "../api/files.js";
import type { FileViewProps } from "./view-registry.js";

/** Whole-file reads for rendering stop here; a larger page renders its first part. */
export const HTML_RENDER_MAX_BYTES = 2 * 1024 * 1024;

export const HTML_FRAME_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src data:";

/** The srcdoc: the page behind a CSP meta element that precedes everything it holds. */
export function sandboxedDocument(html: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${HTML_FRAME_CSP}">${html}`;
}

export function HtmlFrame(props: { html: string; title: string }) {
  return <iframe className="viewer-html-frame" title={props.title} sandbox="" referrerPolicy="no-referrer" srcDoc={sandboxedDocument(props.html)} />;
}

export function HtmlView(props: FileViewProps) {
  const { read } = props;
  const [whole, setWhole] = useState<{ revision: string; text: string } | null>(null);
  const needsWhole = read.text !== null && read.truncated && read.bytes <= HTML_RENDER_MAX_BYTES;
  useEffect(() => {
    if (!needsWhole) return;
    let live = true;
    readWholeFile(props.bridge, props.root, props.path).then((full) => {
      if (live && full.text !== null) setWhole({ revision: full.disk_revision, text: full.text });
    }, () => undefined);
    return () => { live = false; };
  }, [needsWhole, props.bridge, props.root, props.path, read.disk_revision]);
  if (read.tier === "binary" || read.text === null) {
    return <div className="viewer-doc-notice">This file is binary or not UTF-8 ({read.bytes} bytes), so it cannot render as HTML.</div>;
  }
  const text = whole !== null && whole.revision === read.disk_revision ? whole.text : read.text;
  const partial = read.truncated && text === read.text;
  return (
    <div className="viewer-media">
      <div className="viewer-media-bar">
        <span className="muted">Sandboxed: scripts, forms, and network loads are off.</span>
      </div>
      {partial && !needsWhole ? <div className="viewer-doc-notice">Rendering the first part of a large file ({read.bytes} bytes on disk).</div> : null}
      <HtmlFrame html={text} title={props.path} />
    </div>
  );
}
