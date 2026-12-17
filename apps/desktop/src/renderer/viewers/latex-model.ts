// KAI-122 lane I: one compile per LaTeX file revision, shared by the LaTeX kind's views. The PDF
// and Log views mount and unmount as the user switches between them; this store keeps their
// compile, so a switch never recompiles. A new disk revision of the opened file starts a new
// compile (kairosd answers from its cache when nothing it read changed); Recompile forces one.
// No React here: latex-kind.tsx subscribes with a hook.
//
// The PDF's bytes stay in this store (M15-C2: no byte arrays in React state or props). Views see a
// LatexShown, the answer without its bytes plus `pdf_key` (the PDF's sha256), and hand PdfCanvas a
// PdfSource whose loader calls pdfBytes(pdf_key). The same PDF again keeps its key, so a Recompile
// that changes nothing does not reopen it.
import { joinDisplayParts } from "@kairos/domain/format-status";
import type { LatexResult } from "../api/latex.js";
import type { FileRoot } from "../workbench/intents.js";

/** A compile answer as the views see it: everything but the PDF's bytes. */
export type LatexShown = Omit<LatexResult, "pdf"> & { pdf_key: string | null };

export type LatexState =
  /** `previous` is the last result for this file while a Recompile runs, so the pane keeps it. */
  | { phase: "compiling"; previous: LatexShown | null }
  | { phase: "ready"; result: LatexShown }
  /** The running kairosd or this app's relay does not know file.compile_latex yet. */
  | { phase: "service" }
  | { phase: "error"; message: string };

export type Compile = (root: FileRoot, path: string, force: boolean) => Promise<LatexResult>;

/** Entries kept (each names at most one PDF); the oldest goes first. */
export const LATEX_STORE_LIMIT = 8;

export const latexKey = (root: FileRoot, path: string, revision: string): string => `${JSON.stringify(root)}\u0000${path}\u0000${revision}`;

type Entry = { state: LatexState; listeners: Set<() => void>; running: boolean };

export class LatexCompiles {
  private readonly entries = new Map<string, Entry>();
  /** The last good result per file (any revision), shown while a newer revision compiles. */
  private readonly lastByFile = new Map<string, LatexShown>();
  /** PDF bytes by pdf_key; only keys an entry or lastByFile names are kept. */
  private readonly pdfs = new Map<string, Uint8Array>();
  /** Results the PDF view already switched to Log for, so the user can switch back. */
  private readonly shownLog = new WeakSet<LatexShown>();

  private readonly compile: Compile;
  private readonly isMissingService: (error: unknown) => boolean;
  private readonly limit: number;

  constructor(compile: Compile, isMissingService: (error: unknown) => boolean, limit = LATEX_STORE_LIMIT) {
    this.compile = compile;
    this.isMissingService = isMissingService;
    this.limit = limit;
  }

  get(key: string): LatexState | undefined {
    return this.entries.get(key)?.state;
  }

  subscribe(key: string, listener: () => void): () => void {
    const entry = this.entries.get(key);
    if (entry === undefined) return () => {};
    entry.listeners.add(listener);
    return () => entry.listeners.delete(listener);
  }

  /** Starts the compile for this revision unless one exists; returns the key. */
  ensure(root: FileRoot, path: string, revision: string): string {
    const key = latexKey(root, path, revision);
    if (!this.entries.has(key)) this.start(key, root, path, false);
    return key;
  }

  /** Recompile (force). A compile already running for this key is left to finish. */
  recompile(root: FileRoot, path: string, revision: string): void {
    const key = latexKey(root, path, revision);
    const entry = this.entries.get(key);
    if (entry?.running) return;
    this.start(key, root, path, true);
  }

  /** The compiled PDF named by a LatexShown's pdf_key, while any kept result names it. */
  pdfBytes(key: string): Uint8Array | undefined {
    return this.pdfs.get(key);
  }

  /** True once per failed result: the PDF view switches to Log the first time it sees it. */
  claimLogSwitch(result: LatexShown): boolean {
    if (this.shownLog.has(result)) return false;
    this.shownLog.add(result);
    return true;
  }

  private start(key: string, root: FileRoot, path: string, force: boolean): void {
    const fileKey = `${JSON.stringify(root)}\u0000${path}`;
    const current = this.entries.get(key);
    const previous = current?.state.phase === "ready" ? current.state.result : this.lastByFile.get(fileKey) ?? null;
    const entry: Entry = current ?? { state: { phase: "compiling", previous }, listeners: new Set(), running: true };
    entry.state = { phase: "compiling", previous };
    entry.running = true;
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.trim();
    this.emit(entry);
    this.compile(root, path, force).then(
      (fresh) => {
        entry.running = false;
        const { pdf, ...rest } = fresh;
        const pdfKey = pdf === null ? null : fresh.pdf_sha256 ?? fresh.output_id ?? key;
        if (pdf !== null && pdfKey !== null) this.pdfs.set(pdfKey, pdf);
        const result: LatexShown = { ...rest, pdf_key: pdfKey };
        entry.state = { phase: "ready", result };
        this.lastByFile.delete(fileKey);
        this.lastByFile.set(fileKey, result);
        while (this.lastByFile.size > this.limit) this.lastByFile.delete(this.lastByFile.keys().next().value!);
        this.emit(entry);
        this.trim();
      },
      (error: unknown) => {
        entry.running = false;
        entry.state = this.isMissingService(error) ? { phase: "service" } : { phase: "error", message: error instanceof Error ? error.message : String(error) };
        this.emit(entry);
        this.trim();
      },
    );
  }

  private trim(): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.limit) break;
      if (entry.listeners.size === 0 && !entry.running) this.entries.delete(key);
    }
    const named = new Set<string>();
    const name = (shown: LatexShown | null): void => {
      if (shown !== null && shown.pdf_key !== null) named.add(shown.pdf_key);
    };
    for (const entry of this.entries.values()) name(entry.state.phase === "ready" ? entry.state.result : entry.state.phase === "compiling" ? entry.state.previous : null);
    for (const shown of this.lastByFile.values()) name(shown);
    for (const key of [...this.pdfs.keys()]) if (!named.has(key)) this.pdfs.delete(key);
  }

  private emit(entry: Entry): void {
    for (const listener of [...entry.listeners]) listener();
  }
}

/** "1 error", "3 errors". */
export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** The status line under the views' bar: what ran, how long, from the cache or not. */
export function describeResult(result: LatexShown): string {
  const parts: string[] = [];
  if (result.status === "compiled") parts.push(result.cached ? "From the cache" : "Compiled");
  else if (result.status === "failed") parts.push(result.reason === "timeout" ? "Timed out" : "Failed");
  else parts.push("Not compiled");
  if (result.main_path !== result.path) parts.push(`main file ${result.main_path}`);
  if (result.engine !== null) parts.push(`Tectonic ${result.engine.version}`);
  if (result.status !== "unavailable") parts.push(result.duration_ms < 1000 ? `${result.duration_ms} ms` : `${(result.duration_ms / 1000).toFixed(1)} s`);
  if (result.errors.length > 0) parts.push(plural(result.errors.length, "error"));
  return joinDisplayParts(parts);
}

/** A located error's file as a path under the root: relative to the main file's folder, when it is one. */
export function errorTarget(mainPath: string, file: string | null): string | null {
  if (file === null || file === "" || file.startsWith("/") || /^[a-z]+:/i.test(file)) return null;
  const parts = mainPath.split("/").slice(0, -1);
  // TeX names an \input file as written, often without its .tex.
  const last = file.slice(file.lastIndexOf("/") + 1);
  if (!last.includes(".")) file = `${file}.tex`;
  for (const part of file.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  const joined = parts.join("/");
  return /\.(tex|bib)$/i.test(joined) ? joined : null;
}
