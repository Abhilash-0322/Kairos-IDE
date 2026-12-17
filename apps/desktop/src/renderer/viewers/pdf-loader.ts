// KAI-122 lane H: loads pdf.js (pdfjs-dist, pinned in apps/desktop/package.json, bundled; no CDN)
// on first use. Each document gets its own worker, started from this app's own bundle
// (pdf-worker.ts, script-src 'self'), and closing the document terminates it: a shared worker
// port does not survive pdf.js destroying the document that first used it. Documents open with
// no XFA and no worker fetches: everything the worker needs arrives as bytes.
import type { PDFDocumentProxy } from "pdfjs-dist";

type PdfLib = typeof import("pdfjs-dist");
let lib: Promise<PdfLib> | null = null;

export function loadPdfjs(): Promise<PdfLib> {
  lib ??= import("pdfjs-dist").catch((error: unknown) => {
    lib = null;
    throw error;
  });
  return lib;
}

export type OpenedPdf = { doc: PDFDocumentProxy; close: () => void };

/** Opens a PDF from bytes. pdf.js transfers what it is given, so the caller's array is copied. */
export async function openPdf(data: Uint8Array): Promise<OpenedPdf> {
  const pdfjs = await loadPdfjs();
  const port = new Worker(new URL("./pdf-worker.ts", import.meta.url), { type: "module" });
  const worker = pdfjs.PDFWorker.create({ port });
  const task = pdfjs.getDocument({ data: data.slice(), worker, enableXfa: false, useWorkerFetch: false, stopAtErrors: false });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    void task.destroy().finally(() => {
      worker.destroy();
      port.terminate();
    });
  };
  try {
    return { doc: await task.promise, close };
  } catch (error) {
    close();
    throw error;
  }
}
