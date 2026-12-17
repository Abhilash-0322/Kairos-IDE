// M18 document state, outside React (KAI-091 Lane 4): one file read plus the
// visible-only file.stat poll. Every outcome keeps polling while visible, so a
// document that does not exist yet (a task's plan.md before the agent writes
// it), a refused read, or a deleted file recovers on its own once the file is
// there. Review of 260f463: a failed read used to stop polling for good.
import type { FileRead, FileStat } from "../api/files.js";
import type { Timers } from "../workbench/layout.js";
import { DocumentWatcher } from "./document-watch.js";

export type DocumentState =
  | { phase: "loading" }
  | { phase: "missing" }
  | { phase: "error"; message: string }
  | { phase: "ready"; read: FileRead; deleted: boolean };

/** Watcher revision for "no readable file yet": any real revision differs from it. */
export const NO_REVISION = "kairos:no-revision";

export function errorText(error: unknown): string {
  const e = error as { code?: unknown; message?: unknown } | null;
  const message = typeof e?.message === "string" ? e.message : String(error);
  return typeof e?.code === "string" && !message.includes(e.code) ? `${e.code}: ${message}` : message;
}

const isNotFound = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "E_NOT_FOUND";

export class DocumentModel {
  private state: DocumentState = { phase: "loading" };
  private generation = 0;
  private disposed = false;
  private readonly watcher: DocumentWatcher;
  private readonly read: () => Promise<FileRead>;
  private readonly onState: (state: DocumentState) => void;

  constructor(opts: { read: () => Promise<FileRead>; stat: () => Promise<FileStat | undefined>; onState: (state: DocumentState) => void; timers?: Timers }) {
    this.read = opts.read;
    this.onState = opts.onState;
    this.watcher = new DocumentWatcher({
      stat: opts.stat,
      onChange: (change) => {
        if (change.kind === "changed") { this.load(); return; }
        // Gone or never there: keep the last read on screen, flagged; else say it is missing.
        if (this.state.phase === "ready") { if (!this.state.deleted) this.set({ ...this.state, deleted: true }); }
        else if (this.state.phase !== "missing") this.set({ phase: "missing" });
        this.watcher.setRevision(NO_REVISION);
      },
      ...(opts.timers !== undefined ? { timers: opts.timers } : {}),
    });
  }

  get current(): DocumentState { return this.state; }

  load(): void {
    const gen = ++this.generation;
    this.read().then((read) => {
      if (this.disposed || gen !== this.generation) return;
      this.set({ phase: "ready", read, deleted: false });
      this.watcher.setRevision(read.disk_revision);
    }).catch((error: unknown) => {
      if (this.disposed || gen !== this.generation) return;
      // A last good read stays visible; otherwise show why. Either way the
      // poll keeps checking, and a file that appears is read.
      if (this.state.phase === "ready") this.set({ ...this.state, deleted: isNotFound(error) || this.state.deleted });
      else this.set(isNotFound(error) ? { phase: "missing" } : { phase: "error", message: errorText(error) });
      this.watcher.setRevision(NO_REVISION);
    });
  }

  setVisible(visible: boolean): void {
    this.watcher.setVisible(visible);
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.watcher.dispose();
  }

  private set(state: DocumentState): void {
    this.state = state;
    if (!this.disposed) this.onState(state);
  }
}
