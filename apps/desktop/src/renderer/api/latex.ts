// KAI-122 lane I: the typed wrapper for `file.compile_latex` (kairosd services/kairosd/src/latex,
// KSP latex.schema.json). One call compiles (or answers from kairosd's cache) and carries the
// first PDF window; later windows pass output_id back, so every frame stays under the KSP control
// cap. The whole PDF is assembled here into one Uint8Array for the PDF view.
import type { KairosBridge } from "../bridge.js";
import type { FileRoot } from "../workbench/intents.js";
import { errorCode, errorDetails } from "./files.js";

export type LatexStatus = "compiled" | "failed" | "unavailable";
export type LatexReason = "errors" | "timeout" | "output_too_large" | "tectonic_missing" | "spawn_failed" | "not_tex" | "not_main";
export type LatexError = { file: string | null; line: number | null; message: string };
type PdfWindow = { size: number; sha256: string; offset: number; data_base64: string; eof: boolean };
type Answer = {
  status: LatexStatus;
  reason: LatexReason | null;
  message: string | null;
  path: string;
  main_path: string;
  output_id: string | null;
  cached: boolean;
  engine: { name: "tectonic"; version: string } | null;
  duration_ms: number;
  compiled_at: string | null;
  log: string;
  log_truncated: boolean;
  errors: LatexError[];
  pdf: PdfWindow | null;
};

/** A finished compile: the answer's fields, with the whole PDF (null unless compiled). */
export type LatexResult = Omit<Answer, "pdf"> & { pdf: Uint8Array | null; pdf_sha256: string | null };

/** The PDF size kairosd will compile at most (latex.schema.json); a guard on what we assemble. */
export const LATEX_PDF_MAX_BYTES = 25_000_000;

export function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

const isGone = (error: unknown): boolean => errorCode(error) === "E_NOT_FOUND" && errorDetails(error)["reason"] === "output_gone";

async function once(bridge: KairosBridge, root: FileRoot, path: string, force: boolean): Promise<LatexResult> {
  const first = (await bridge.ksp.call("file.compile_latex", { root, path, ...(force ? { force: true } : {}) })) as Answer;
  const { pdf: window, ...rest } = first;
  if (window === null || first.output_id === null) return { ...rest, pdf: null, pdf_sha256: null };
  if (window.size > LATEX_PDF_MAX_BYTES) throw new Error(`the compiled PDF is ${window.size} bytes, over the ${LATEX_PDF_MAX_BYTES}-byte limit`);
  const data = new Uint8Array(window.size);
  let chunk = decodeBase64(window.data_base64);
  data.set(chunk, 0);
  let offset = chunk.length;
  let eof = window.eof;
  while (!eof) {
    if (chunk.length === 0) throw new Error("file.compile_latex returned an empty window before the end of the PDF");
    const next = (await bridge.ksp.call("file.compile_latex", { root, path, output_id: first.output_id, offset })) as Answer;
    if (next.pdf === null || next.pdf.size !== window.size || next.pdf.offset !== offset) throw new Error("the compiled PDF changed while it was read");
    chunk = decodeBase64(next.pdf.data_base64);
    if (offset + chunk.length > data.length) throw new Error("file.compile_latex returned more bytes than the PDF holds");
    data.set(chunk, offset);
    offset += chunk.length;
    eof = next.pdf.eof;
  }
  if (offset !== data.length) throw new Error(`the compiled PDF arrived short (${offset} of ${data.length} bytes)`);
  return { ...rest, pdf: data, pdf_sha256: window.sha256 };
}

/**
 * Compiles `path` (or reads kairosd's cached output) and returns the whole PDF. `force` is the
 * viewer's Recompile. An output pruned from kairosd's cache between windows is fetched again once.
 */
export async function compileLatex(bridge: KairosBridge, root: FileRoot, path: string, options: { force?: boolean } = {}): Promise<LatexResult> {
  try {
    return await once(bridge, root, path, options.force === true);
  } catch (error) {
    if (!isGone(error)) throw error;
    return once(bridge, root, path, true);
  }
}
