// KAI-122 lane H: the image kind's views. Image shows the file from a data: URL (the app CSP
// allows img-src 'self' data:), fitted to the pane or at 100 %. An SVG is drawn as an image too,
// never as inline DOM, so its scripts and links never run. Info lists size, dimensions, type,
// path and revision.
import { useEffect, useState } from "react";
import { rootLabel } from "./root-label.js";
import { formatSize, useFileBytes, type BytesState } from "./file-bytes.js";
import { ServiceNote } from "./service-note.js";
import type { FileViewProps } from "./view-registry.js";

export type ImageZoom = "fit" | "actual";

/** The loading, too-large, old-service, and error states every byte view shares. */
export function BytesStatus(props: { state: BytesState; path: string; what: string }) {
  const { state } = props;
  if (state.phase === "loading") return <div className="pane-empty">Loading {props.path}…</div>;
  if (state.phase === "unsupported") return <ServiceNote what={props.what} />;
  if (state.phase === "too_large") return <div className="pane-empty"><div><p>{props.path} is too large to preview ({formatSize(state.size)}).</p><p className="muted">The viewer reads files up to 25 MB.</p></div></div>;
  if (state.phase === "error") return <div className="pane-empty"><div><p>Could not read {props.path}</p><p className="muted">{state.message}</p></div></div>;
  return null;
}

/** A file whose bytes are not the image its extension names (kairosd checks the magic bytes). */
const isImageType = (type: string): boolean => type.startsWith("image/");

export function ImageView(props: FileViewProps) {
  const state = useFileBytes(props.bridge, props.root, props.path, props.read.disk_revision, { url: true });
  const url = state.phase === "ready" ? state.url : null;
  const [zoom, setZoom] = useState<ImageZoom>("fit");
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const broken = url !== null && brokenUrl === url;
  if (state.phase !== "ready") return <BytesStatus state={state} path={props.path} what="This image" />;
  if (!isImageType(state.file.media_type)) {
    return <div className="viewer-doc-notice">{props.path} does not hold the image its name says ({state.file.media_type}).</div>;
  }
  return (
    <div className="viewer-media">
      <div className="viewer-media-bar">
        <span className="wb-segmented" role="group" aria-label="Image zoom">
          <button type="button" aria-pressed={zoom === "fit"} onClick={() => setZoom("fit")}>Fit</button>
          <button type="button" aria-pressed={zoom === "actual"} onClick={() => setZoom("actual")}>100%</button>
        </span>
        <span className="muted">{state.file.media_type} · {formatSize(state.file.size)}</span>
      </div>
      {broken ? <div className="viewer-doc-notice">This image could not be decoded.</div> : null}
      {url !== null ? (
        <div className={`viewer-image-stage ${zoom}`}>
          <img src={url} alt={props.path} draggable={false} onError={() => setBrokenUrl(url)} />
        </div>
      ) : null}
    </div>
  );
}

export function ImageInfoView(props: FileViewProps) {
  const state = useFileBytes(props.bridge, props.root, props.path, props.read.disk_revision, { url: true });
  const url = state.phase === "ready" ? state.url : null;
  const [measured, setMeasured] = useState<{ url: string; w: number; h: number } | null>(null);
  const size = measured !== null && measured.url === url ? measured : null;
  useEffect(() => {
    if (url === null || typeof Image === "undefined") return;
    const img = new Image();
    const run = { live: true };
    img.onload = () => { if (run.live) setMeasured({ url, w: img.naturalWidth, h: img.naturalHeight }); };
    img.src = url;
    return () => { run.live = false; };
  }, [url]);
  const rows: [string, string][] = [
    ["Path", `${rootLabel(props.root)} / ${props.path}`],
    ["Size", `${formatSize(props.read.bytes)} (${props.read.bytes.toLocaleString("en-US")} bytes)`],
  ];
  if (state.phase === "ready") rows.push(["Type", state.file.media_type]);
  if (size !== null) rows.push(["Dimensions", `${size.w} × ${size.h} px`]);
  rows.push(["Revision", props.read.disk_revision]);
  return <InfoTable rows={rows} />;
}

export function InfoTable(props: { rows: readonly (readonly [string, string])[] }) {
  return (
    <dl className="viewer-info">
      {props.rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
    </dl>
  );
}
