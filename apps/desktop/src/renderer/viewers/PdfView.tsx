// KAI-122 lane H: the PDF kind's views. PdfCanvas draws a document's pages with pdf.js
// (pdf-loader.ts) in a scrolling column, fitted to the pane's width by default, or at a zoom.
// Pages draw only near the viewport and release their canvas when they scroll far away, so a
// long document holds a few page bitmaps, not hundreds. A PDF that pdf.js cannot open shows why,
// never a blank pane. Lane I's LaTeX view reuses PdfCanvas for its compiled output.
// React holds the opened document, never the PDF's bytes (M15-C2): PdfCanvas takes a PdfSource,
// a key plus a loader its effect calls.
import { useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { openPdf } from "./pdf-loader.js";
import { formatSize, loadBytes, useFileBytes } from "./file-bytes.js";
import { BytesStatus, InfoTable } from "./ImageView.js";
import { rootLabel } from "./root-label.js";
import type { FileViewProps } from "./view-registry.js";

/** CSS pixels per PDF point at 100 % (pdf.js's PDF_TO_CSS_UNITS). */
export const PDF_CSS_UNITS = 96 / 72;
export const PDF_ZOOM_STEPS: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
const PAGE_GAP = 12;
const SIDE_PADDING = 16;

export type PdfZoom = { kind: "fit" } | { kind: "scale"; scale: number };

/** The scale that fits a page `pageWidth` points wide into `paneWidth` CSS pixels. */
export function fitScale(paneWidth: number, pageWidth: number): number {
  if (!(pageWidth > 0) || !(paneWidth > 0)) return 1;
  return Math.max(0.1, (paneWidth - 2 * SIDE_PADDING) / (pageWidth * PDF_CSS_UNITS));
}

/** The next zoom step above or below `scale`. */
export function stepZoom(scale: number, direction: 1 | -1): number {
  if (direction === 1) return PDF_ZOOM_STEPS.find((s) => s > scale + 1e-6) ?? PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1]!;
  return [...PDF_ZOOM_STEPS].reverse().find((s) => s < scale - 1e-6) ?? PDF_ZOOM_STEPS[0]!;
}

/**
 * Where a PdfCanvas gets its bytes: `key` names the content (a revision; a new key reloads) and
 * `load` fetches it when the canvas opens it. Lane I passes its compile output this way.
 */
export type PdfSource = { key: string; load: () => Promise<Uint8Array> };

type Opened = { phase: "loading" } | { phase: "ready"; doc: PDFDocumentProxy; sizes: { w: number; h: number }[] } | { phase: "error"; message: string };

/** Opens the source with pdf.js and reads every page's size (points), for placeholders. */
function usePdfDocument(source: PdfSource): Opened {
  const { key, load } = source;
  const [held, setHeld] = useState<{ key: string; state: Opened } | null>(null);
  useEffect(() => {
    const run: { live: boolean; close: (() => void) | null } = { live: true, close: null };
    const setState = (state: Opened) => setHeld({ key, state });
    load().then(openPdf).then(async ({ doc: opened, close: closeDoc }) => {
      run.close = closeDoc;
      if (!run.live) { closeDoc(); return; }
      const first = (await opened.getPage(1)).getViewport({ scale: 1 });
      const sizes = Array.from({ length: opened.numPages }, () => ({ w: first.width, h: first.height }));
      if (run.live) setState({ phase: "ready", doc: opened, sizes: [...sizes] });
      // Real sizes for mixed-size documents, a page at a time; placeholders use page 1's meanwhile.
      for (let n = 2; n <= opened.numPages && run.live; n += 1) {
        const v = (await opened.getPage(n)).getViewport({ scale: 1 });
        if (v.width !== first.width || v.height !== first.height) {
          sizes[n - 1] = { w: v.width, h: v.height };
          if (run.live) setState({ phase: "ready", doc: opened, sizes: [...sizes] });
        }
      }
    }).catch((error: unknown) => {
      if (run.live) setState({ phase: "error", message: error instanceof Error ? error.message : String(error) });
    });
    return () => {
      run.live = false;
      run.close?.();
    };
  }, [key, load]);
  return held !== null && held.key === key ? held.state : { phase: "loading" };
}

function PdfPage(props: { doc: PDFDocumentProxy; number: number; width: number; height: number; scale: number; scroller: HTMLElement | null }) {
  const holder = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [near, setNear] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    const el = holder.current;
    if (el === null || typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const observer = new IntersectionObserver((entries) => setNear(entries.some((e) => e.isIntersecting)), { root: props.scroller, rootMargin: "150% 0px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [props.scroller]);

  useEffect(() => {
    const c = canvas.current;
    if (c === null) return;
    if (!near) {
      // Far from view: give the bitmap back.
      c.width = 0;
      c.height = 0;
      return;
    }
    const run: { live: boolean; task: RenderTask | null } = { live: true, task: null };
    props.doc.getPage(props.number).then((page) => {
      if (!run.live) return;
      const viewport = page.getViewport({ scale: props.scale * PDF_CSS_UNITS });
      const ratio = Math.min(globalThis.devicePixelRatio || 1, 2);
      c.width = Math.floor(viewport.width * ratio);
      c.height = Math.floor(viewport.height * ratio);
      c.style.width = `${Math.floor(viewport.width)}px`;
      c.style.height = `${Math.floor(viewport.height)}px`;
      run.task = page.render({ canvas: c, viewport, ...(ratio !== 1 ? { transform: [ratio, 0, 0, ratio, 0, 0] } : {}) });
      return run.task.promise.then(() => { if (run.live) setFailed(null); });
    }).catch((error: unknown) => {
      const name = (error as { name?: unknown } | null)?.name;
      if (run.live && name !== "RenderingCancelledException") setFailed(error instanceof Error ? error.message : String(error));
    });
    return () => {
      run.live = false;
      run.task?.cancel();
    };
  }, [near, props.doc, props.number, props.scale]);

  return (
    <div ref={holder} className="viewer-pdf-page" style={{ width: Math.floor(props.width), height: Math.floor(props.height) }} data-page={props.number}>
      <canvas ref={canvas} aria-label={`Page ${props.number}`} />
      {failed !== null ? <div className="viewer-doc-notice bad">Page {props.number} could not be drawn: {failed}</div> : null}
    </div>
  );
}

/** A PDF document: pages in a scrolling column, fit-width or zoomed. */
export function PdfCanvas(props: { source: PdfSource }) {
  const opened = usePdfDocument(props.source);
  const [zoom, setZoom] = useState<PdfZoom>({ kind: "fit" });
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [paneWidth, setPaneWidth] = useState(0);

  useEffect(() => {
    // ResizeObserver reports the first size on observe, then every change.
    if (scroller === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setPaneWidth(scroller.clientWidth));
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scroller]);

  if (opened.phase === "loading") return <div className="pane-empty">Opening the PDF…</div>;
  if (opened.phase === "error") {
    return <div className="pane-empty"><div><p>This PDF could not be opened.</p><p className="muted">{opened.message}</p></div></div>;
  }
  const widest = Math.max(...opened.sizes.map((s) => s.w));
  const scale = zoom.kind === "fit" ? fitScale(paneWidth, widest) : zoom.scale;
  const percent = Math.round(scale * 100);
  return (
    <div className="viewer-media">
      <div className="viewer-media-bar">
        <span className="wb-segmented" role="group" aria-label="PDF zoom">
          <button type="button" aria-pressed={zoom.kind === "fit"} onClick={() => setZoom({ kind: "fit" })}>Fit width</button>
          <button type="button" aria-label="Zoom out" onClick={() => setZoom({ kind: "scale", scale: stepZoom(scale, -1) })}>−</button>
          <button type="button" aria-pressed={zoom.kind === "scale" && zoom.scale === 1} onClick={() => setZoom({ kind: "scale", scale: 1 })}>{percent}%</button>
          <button type="button" aria-label="Zoom in" onClick={() => setZoom({ kind: "scale", scale: stepZoom(scale, 1) })}>+</button>
        </span>
        <span className="muted">{opened.doc.numPages} {opened.doc.numPages === 1 ? "page" : "pages"}</span>
      </div>
      <div ref={setScroller} className="viewer-pdf-scroll" style={{ gap: PAGE_GAP }}>
        {opened.sizes.map((size, i) => (
          <PdfPage key={i} doc={opened.doc} number={i + 1} width={size.w * scale * PDF_CSS_UNITS} height={size.h * scale * PDF_CSS_UNITS} scale={scale} scroller={scroller} />
        ))}
      </div>
    </div>
  );
}

const isPdf = (type: string): boolean => type === "application/pdf";

/** The file's bytes as a PdfSource; loadBytes's cache makes the second load free. */
function useFileSource(props: FileViewProps): PdfSource {
  const { bridge, root, path } = props;
  const revision = props.read.disk_revision;
  return useMemo(() => ({
    key: `${path}\u0000${revision}`,
    load: async () => {
      const file = await loadBytes(bridge, root, path, revision);
      if (file.data === null) throw new Error("the file is too large to preview");
      return file.data;
    },
  }), [bridge, root, path, revision]);
}

export function PdfView(props: FileViewProps) {
  const state = useFileBytes(props.bridge, props.root, props.path, props.read.disk_revision);
  const source = useFileSource(props);
  if (state.phase !== "ready") return <BytesStatus state={state} path={props.path} what="This PDF" />;
  if (!isPdf(state.file.media_type)) {
    return <div className="viewer-doc-notice">{props.path} does not hold a PDF ({state.file.media_type}).</div>;
  }
  return <PdfCanvas source={source} />;
}

export function PdfInfoView(props: FileViewProps) {
  const state = useFileBytes(props.bridge, props.root, props.path, props.read.disk_revision);
  const source = useFileSource(props);
  const pdf = state.phase === "ready" && isPdf(state.file.media_type);
  const [counted, setCounted] = useState<{ key: string; pages: number } | null>(null);
  const pages = counted !== null && counted.key === source.key ? counted.pages : null;
  useEffect(() => {
    if (!pdf) return;
    const run: { live: boolean; close: (() => void) | null } = { live: true, close: null };
    source.load().then(openPdf).then((d) => { run.close = d.close; if (run.live) setCounted({ key: source.key, pages: d.doc.numPages }); else d.close(); }).catch(() => undefined);
    return () => { run.live = false; run.close?.(); };
  }, [pdf, source]);
  const rows: [string, string][] = [
    ["Path", `${rootLabel(props.root)} / ${props.path}`],
    ["Size", `${formatSize(props.read.bytes)} (${props.read.bytes.toLocaleString("en-US")} bytes)`],
  ];
  if (state.phase === "ready") rows.push(["Type", state.file.media_type]);
  if (pages !== null) rows.push(["Pages", String(pages)]);
  rows.push(["Revision", props.read.disk_revision]);
  return <InfoTable rows={rows} />;
}
