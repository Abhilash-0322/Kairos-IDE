// KAI-091 Lane 5 (M17 save and conflict flow, pipeline P7): one open file's
// state, kept outside React and CodeMirror so node tests drive it with the
// fake bridge. The session owns the base (the text and disk revision last
// read), the save attempts (one command_id each), the three-way auto-merge on
// E_REVISION_CONFLICT, the disk poll that reloads clean buffers, and drafts.
// The editor view is a BufferHost the session reads and writes through.
import type { KairosBridge } from "../bridge.js";
import { errorCode, errorDetails, errorMessage, readFile, readWholeFile, saveFile, fitsOneSave, statFiles, type FileRead, type FileStat } from "../api/files.js";
import { uuidv7 } from "../uuid.js";
import type { FileRoot } from "../workbench/intents.js";
import { DraftStore, type Draft } from "./drafts.js";
import { merge3 } from "./merge3.js";

/** The editor view as the session sees it. set() applies minimal edits so the cursor stays. */
export type BufferHost = { get(): string; set(text: string): void };

export type EditorMode = "edit" | "readonly" | "viewer" | "binary";

export type EditorBanner =
  | { kind: "draft"; savedAt: number; stale: boolean }
  | { kind: "conflict"; reason: "save" | "disk" | "draft"; theirs: string; theirsRevision: string; blocking: boolean }
  | { kind: "deleted" }
  /** The daemon refused the save (E_READ_ONLY): the text stays, as a draft, until copied or discarded. */
  | { kind: "refused"; message: string }
  | null;

export type EditorSnapshot = {
  phase: "loading" | "ready" | "error";
  error: string | null;
  read: FileRead | null;
  mode: EditorMode;
  readOnlyReason: string | null;
  /** Syntax highlighting: full tier without long lines. */
  highlight: boolean;
  /** Compare (merge view) is available: full tier only (M17: no merge view for 2 to 16 MiB). */
  canCompare: boolean;
  comparing: boolean;
  dirty: boolean;
  saving: boolean;
  banner: EditorBanner;
  notice: { text: string; tone: "info" | "success" | "warning" | "danger" } | null;
  /** Bumps whenever the session replaces the buffer wholesale (open, viewer page). */
  generation: number;
  /** KAI-181: the file does not exist yet; poll() keeps trying, so an agent's new plan opens once written. */
  missing?: boolean;
};

export type SaveOutcome = "saved" | "merged" | "conflict" | "blocked" | "readonly" | "busy" | "deleted" | "error" | "unchanged";

export type SessionOptions = {
  drafts?: DraftStore;
  newId?: () => string;
  /** Opens another path in the same root (Save copy, Save as). */
  openPath?: (path: string) => void;
  /** Delay before a typing pause flushes a draft (M17: about 1 s). */
  draftDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
};

/** Merge-then-save rounds before a racing writer turns into a visible conflict. */
const MAX_SAVE_ROUNDS = 3;
/** Viewer tier window size (one file.read page). */
export const VIEWER_WINDOW_BYTES = 196_608;

/** Editor buffers are LF; the daemon re-applies a CRLF file's endings on save. */
export function toBufferText(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

/** `name.ts` → `name.mine.ts`, then `name.mine-2.ts`, … (Save copy). */
export function copyPathFor(path: string, n: number): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  return `${dir}${stem}.mine${n > 1 ? `-${n}` : ""}${ext}`;
}

export class EditorSession {
  private snap: EditorSnapshot = {
    phase: "loading", error: null, read: null, mode: "edit", readOnlyReason: null, highlight: false, canCompare: false,
    comparing: false, dirty: false, saving: false, banner: null, notice: null, generation: 0,
  };
  private readonly listeners = new Set<() => void>();
  private host: BufferHost | null = null;
  private fallbackText = "";
  /** The text and revision last read from (or saved to) disk: the merge base. */
  baseText = "";
  baseRevision: string | null = null;
  private deleted = false;
  private pendingDraft: Draft | null = null;
  /**
   * A restored stale draft keeps its own base revision until its conflict is
   * resolved, so a flush never relabels it as based on the current disk.
   */
  private draftBase: { revision: string | null } | null = null;
  /** Bumps whenever the base changes, so an await that spans a save or reload can tell its result is stale. */
  private epoch = 0;
  /** The daemon refused a save: the editor is read-only but the text is unsaved work. */
  private refused = false;
  /** A disk revision already surfaced as a conflict, so polling does not re-read it every tick. */
  private seenRevision: string | null = null;
  private draftTimer: unknown = null;
  private disposed = false;
  private readonly drafts: DraftStore;
  private readonly newId: () => string;
  private readonly now: () => number;

  private readonly bridge: KairosBridge;
  readonly root: FileRoot;
  readonly path: string;
  private opts: SessionOptions;

  constructor(bridge: KairosBridge, root: FileRoot, path: string, opts: SessionOptions = {}) {
    this.bridge = bridge;
    this.root = root;
    this.path = path;
    this.opts = opts;
    this.drafts = opts.drafts ?? DraftStore.browser();
    this.newId = opts.newId ?? (() => uuidv7());
    this.now = opts.now ?? Date.now;
  }

  /** Where Save copy and Save as open the new path (the panel sets it once mounted). */
  setOpenPath(openPath: (path: string) => void): void {
    this.opts = { ...this.opts, openPath };
  }

  snapshot(): EditorSnapshot {
    return this.snap;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private update(patch: Partial<EditorSnapshot>): void {
    if (this.disposed) return;
    this.snap = { ...this.snap, ...patch };
    for (const listener of this.listeners) listener();
  }

  attach(host: BufferHost | null): void {
    // Detaching keeps the view's last text, so a remounted view starts from it.
    if (host === null && this.host !== null) this.fallbackText = this.host.get();
    this.host = host;
  }

  /** The buffer text (the attached view, or the last text the session set). */
  text(): string {
    return this.host === null ? this.fallbackText : this.host.get();
  }

  private setText(text: string): void {
    this.fallbackText = text;
    this.host?.set(text);
  }

  private setBase(text: string, revision: string | null): void {
    this.baseText = text;
    this.baseRevision = revision;
    this.seenRevision = revision;
    this.epoch += 1;
  }

  dispose(): void {
    this.flushDraft();
    if (this.draftTimer !== null) (this.opts.clearTimer ?? clearTimeout)(this.draftTimer as ReturnType<typeof setTimeout>);
    this.draftTimer = null;
    // Subscribers unsubscribe themselves; open() revives a disposed session
    // (React may unmount and remount the same component state).
    this.disposed = true;
  }

  // ---- open -------------------------------------------------------------

  async open(quiet = false): Promise<void> {
    this.disposed = false;
    if (!quiet) this.update({ phase: "loading", error: null });
    let read: FileRead;
    try {
      read = await readWholeFile(this.bridge, this.root, this.path);
    } catch (error) {
      const missing = errorCode(error) === "E_NOT_FOUND";
      const message = missing ? `${this.path} does not exist.` : errorMessage(error);
      if (!quiet || this.snap.error !== message) this.update({ phase: "error", error: message, missing });
      return;
    }
    if (this.snap.missing === true) this.update({ missing: false });
    this.applyRead(read);
    if (this.snap.mode !== "edit") return;
    const draft = this.drafts.find(this.root, this.path);
    if (draft !== null && draft.text !== this.baseText) {
      this.pendingDraft = draft;
      this.update({ banner: { kind: "draft", savedAt: draft.saved_at, stale: draft.base_revision !== this.baseRevision } });
    } else if (draft !== null) this.drafts.remove(this.root, this.path);
  }

  private modeFor(read: FileRead): { mode: EditorMode; reason: string | null } {
    if (read.tier === "binary") return { mode: "binary", reason: "Binary file" };
    if (read.tier === "viewer") return { mode: "viewer", reason: "Larger than 16 MiB: read-only windowed view" };
    if (this.root.kind === "repository") return { mode: "readonly", reason: "Repository files are read-only here; edit them in an agent's worktree" };
    if (read.encoding === "other") return { mode: "readonly", reason: "Not UTF-8 text, so it opens read-only" };
    if (read.eol === "mixed") return { mode: "readonly", reason: "Mixed line endings: opened read-only so a save cannot rewrite them" };
    if (read.text !== null && /\r(?!\n)/.test(read.text)) return { mode: "readonly", reason: "Bare carriage returns: opened read-only so a save cannot turn them into new lines" };
    if (read.truncated) return { mode: "readonly", reason: "Only part of the file loaded, so it opens read-only" };
    if (!fitsOneSave(this.root, read.text ?? "")) return { mode: "readonly", reason: this.root.kind === "dropped" ? "Larger than 2 MB: opened read-only" : "Larger than one save frame (about 190 KB): read-only until chunked saves land" };
    return { mode: "edit", reason: null };
  }

  private applyRead(read: FileRead): void {
    const { mode, reason } = this.modeFor(read);
    const text = toBufferText(read.text ?? "");
    this.setBase(text, read.disk_revision);
    this.deleted = false;
    this.refused = false;
    this.setText(text);
    this.update({
      phase: "ready", error: null, read, mode, readOnlyReason: reason,
      highlight: read.tier === "full" && !read.long_lines && mode !== "binary",
      canCompare: read.tier === "full" && mode === "edit",
      comparing: false, dirty: false, banner: null, generation: this.snap.generation + 1,
    });
  }

  /** Viewer tier: loads the window that starts at `offset` bytes. */
  async loadWindow(offset: number): Promise<void> {
    if (this.snap.mode !== "viewer") return;
    try {
      const read = await readFile(this.bridge, this.root, this.path, { offset: Math.max(0, offset), length: VIEWER_WINDOW_BYTES });
      this.setText(toBufferText(read.text ?? ""));
      this.baseRevision = read.disk_revision;
      this.update({ read, generation: this.snap.generation + 1, notice: null });
    } catch (error) {
      this.update({ notice: { text: errorMessage(error), tone: "danger" } });
    }
  }

  // ---- edits and drafts ---------------------------------------------------

  /** The view reports a document change; `dirty` is computed by the view against baseText when it can do so cheaply. */
  edited(dirty?: boolean): void {
    // The buffer is read-only while the draft offer shows; an edit then is ignored.
    if (this.snap.mode !== "edit" || this.pendingDraft !== null) return;
    const isDirty = dirty ?? this.text() !== this.baseText;
    if (isDirty !== this.snap.dirty) this.update({ dirty: isDirty });
    this.scheduleDraft();
  }

  /** KAI-174: replaces the buffer with an edit made in another view of it (a page's Design view). */
  applyText(text: string): void {
    if (this.snap.phase !== "ready" || this.snap.mode !== "edit" || this.pendingDraft !== null) return;
    this.setText(text);
    this.edited();
  }

  private scheduleDraft(): void {
    const set = this.opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const clear = this.opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    if (this.draftTimer !== null) clear(this.draftTimer);
    this.draftTimer = set(() => {
      this.draftTimer = null;
      this.flushDraft();
    }, this.opts.draftDelayMs ?? 1_000);
  }

  /** Writes (or clears) the draft now: on the typing pause and on blur. */
  flushDraft(): void {
    if ((this.snap.mode !== "edit" && !this.refused) || this.snap.phase !== "ready" || this.pendingDraft !== null) return;
    const text = this.text();
    if (text === this.baseText && this.draftBase === null) {
      this.drafts.remove(this.root, this.path);
      return;
    }
    const base = this.draftBase !== null ? this.draftBase.revision : this.baseRevision;
    const kept = this.drafts.put(this.root, this.path, base, text, this.now());
    if (!kept && this.snap.notice?.text !== DRAFT_NOT_KEPT) this.update({ notice: { text: DRAFT_NOT_KEPT, tone: "warning" } });
  }

  restoreDraft(): void {
    const draft = this.pendingDraft;
    if (draft === null) return;
    this.pendingDraft = null;
    this.setText(draft.text);
    if (draft.base_revision === this.baseRevision) {
      this.update({ banner: null, dirty: draft.text !== this.baseText, notice: { text: "Draft restored", tone: "info" } });
    } else {
      // The draft was based on an older disk version whose text is gone, so no
      // merge base exists: the user chooses (Compare, Keep mine, Take disk, Save copy).
      // Until then the stored draft keeps its own base revision.
      this.draftBase = { revision: draft.base_revision };
      this.update({ banner: { kind: "conflict", reason: "draft", theirs: this.baseText, theirsRevision: this.baseRevision ?? "", blocking: true }, dirty: true });
    }
  }

  discardDraft(): void {
    this.pendingDraft = null;
    this.drafts.remove(this.root, this.path);
    this.update({ banner: null });
  }

  // ---- save ---------------------------------------------------------------

  async save(): Promise<SaveOutcome> {
    const s = this.snap;
    if (s.phase !== "ready" || s.mode !== "edit") return "readonly";
    if (s.saving) return "busy";
    if (s.banner?.kind === "draft") {
      this.update({ notice: { text: "Restore or discard the unsaved draft first.", tone: "warning" } });
      return "blocked";
    }
    if (s.banner?.kind === "conflict" && s.banner.blocking) {
      this.update({ notice: { text: "Resolve the disk conflict first: Compare, Keep mine, Take disk, or Save copy.", tone: "warning" } });
      return "blocked";
    }
    if (this.deleted) return this.saveAs(this.path);
    return this.saveRounds(this.baseRevision);
  }

  /** Saves the buffer expecting `expected` on disk; merges and retries on a conflict. */
  private async saveRounds(expected: string | null, forced = false): Promise<SaveOutcome> {
    this.update({ saving: true, notice: null });
    let merged = false;
    try {
      for (let round = 0; round < MAX_SAVE_ROUNDS; round += 1) {
        const mine = this.text();
        if (!fitsOneSave(this.root, mine)) {
          this.update({ notice: { text: this.root.kind === "dropped" ? "This text is larger than 2 MB, so Kairos cannot save it." : "This buffer is larger than one save frame (about 190 KB); saving it needs the chunked save.", tone: "danger" } });
          return "error";
        }
        try {
          const saved = await saveFile(this.bridge, this.newId(), this.root, this.path, mine, expected);
          this.setBase(mine, saved.disk_revision);
          this.draftBase = null;
          this.drafts.remove(this.root, this.path);
          const dirty = this.text() !== mine;
          if (dirty) this.flushDraft();
          this.update({
            dirty, banner: null, comparing: false,
            notice: merged ? { text: "Merged disk changes and saved", tone: "success" } : forced ? { text: "Saved your version over the disk", tone: "success" } : null,
          });
          return merged ? "merged" : "saved";
        } catch (error) {
          const code = errorCode(error);
          if (code === "E_READ_ONLY") {
            // Keep the typed text as unsaved work: a draft, the close prompt, and Save copy stay.
            this.refused = true;
            this.update({ mode: "readonly", readOnlyReason: errorMessage(error), canCompare: false, comparing: false, banner: { kind: "refused", message: errorMessage(error) } });
            this.flushDraft();
            return "readonly";
          }
          if (code !== "E_REVISION_CONFLICT") {
            this.update({ notice: { text: `Save failed: ${errorMessage(error)}`, tone: "danger" } });
            return "error";
          }
          const diskRevision = errorDetails(error)["disk_revision"];
          if (diskRevision === null) {
            this.markDeleted();
            return "deleted";
          }
          let theirs: FileRead;
          try {
            theirs = await readWholeFile(this.bridge, this.root, this.path);
          } catch (readError) {
            if (errorCode(readError) === "E_NOT_FOUND") {
              this.markDeleted();
              return "deleted";
            }
            this.update({ notice: { text: `Save failed: ${errorMessage(readError)}`, tone: "danger" } });
            return "error";
          }
          const theirText = toBufferText(theirs.text ?? "");
          if (forced) {
            // Keep mine covered the disk version the user saw; a newer write is shown, never overwritten unseen.
            this.showConflict("save", theirText, theirs.disk_revision);
            return "conflict";
          }
          if (theirs.tier !== "full" && theirs.tier !== "plain") {
            this.showConflict("save", theirText, theirs.disk_revision);
            return "conflict";
          }
          // Re-read the buffer after the await so keys typed meanwhile are merged too.
          const result = merge3(this.baseText, this.text(), theirText);
          if (!result.clean) {
            this.showConflict("save", theirText, theirs.disk_revision);
            return "conflict";
          }
          this.setText(result.text);
          this.setBase(theirText, theirs.disk_revision);
          expected = theirs.disk_revision;
          merged = true;
        }
      }
      // A writer that keeps racing every round becomes a visible conflict.
      const theirs = await readWholeFile(this.bridge, this.root, this.path).catch(() => null);
      if (theirs !== null) this.showConflict("save", toBufferText(theirs.text ?? ""), theirs.disk_revision);
      return "conflict";
    } finally {
      this.update({ saving: false });
    }
  }

  private showConflict(reason: "save" | "disk", theirs: string, theirsRevision: string): void {
    this.seenRevision = theirsRevision;
    this.update({ banner: { kind: "conflict", reason, theirs, theirsRevision, blocking: reason === "save" }, dirty: true });
  }

  private markDeleted(): void {
    this.deleted = true;
    this.update({ banner: { kind: "deleted" }, dirty: true, comparing: false });
  }

  // ---- conflict choices -----------------------------------------------------

  toggleCompare(): void {
    if (this.snap.banner?.kind !== "conflict" || !this.snap.canCompare) return;
    this.update({ comparing: !this.snap.comparing });
  }

  /** Keep mine: write the buffer over the disk version the banner showed. */
  async keepMine(): Promise<SaveOutcome> {
    const banner = this.snap.banner;
    if (banner?.kind !== "conflict" || this.snap.saving) return "blocked";
    this.pendingDraft = null;
    return this.saveRounds(banner.theirsRevision, true);
  }

  /** Take disk: drop the buffer's changes and follow the disk. */
  takeDisk(): void {
    const banner = this.snap.banner;
    if (banner?.kind !== "conflict") return;
    this.pendingDraft = null;
    this.draftBase = null;
    this.setBase(banner.theirs, banner.theirsRevision);
    this.setText(banner.theirs);
    this.drafts.remove(this.root, this.path);
    this.update({ banner: null, comparing: false, dirty: false, notice: { text: "Took the disk version", tone: "info" } });
  }

  /** Save copy: write the buffer beside the file, open the copy, then follow the disk here. */
  async saveCopy(): Promise<SaveOutcome> {
    const banner = this.snap.banner;
    if ((banner?.kind !== "conflict" && banner?.kind !== "refused") || this.snap.saving) return "blocked";
    if (this.root.kind === "dropped") return "blocked"; // A drop grants that one path, not a copy beside it.
    this.update({ saving: true });
    try {
      const mine = this.text();
      for (let n = 1; n <= 20; n += 1) {
        const copy = copyPathFor(this.path, n);
        try {
          await saveFile(this.bridge, this.newId(), this.root, copy, mine, null);
        } catch (error) {
          if (errorCode(error) === "E_REVISION_CONFLICT") continue;
          this.update({ notice: { text: `Save copy failed: ${errorMessage(error)}`, tone: "danger" } });
          return "error";
        }
        if (banner.kind === "conflict") this.takeDisk();
        else {
          // Refused save: the text now lives in the copy; this editor shows the disk again.
          this.refused = false;
          this.draftBase = null;
          this.setText(this.baseText);
          this.drafts.remove(this.root, this.path);
          this.update({ banner: null, dirty: false });
        }
        this.update({ notice: { text: `Saved your version as ${copy}`, tone: "success" } });
        this.opts.openPath?.(copy);
        return "saved";
      }
      this.update({ notice: { text: "Save copy failed: too many copies already exist", tone: "danger" } });
      return "error";
    } finally {
      this.update({ saving: false });
    }
  }

  /** Save as: write the buffer to `path` (which must not exist). Used when the file was deleted. */
  async saveAs(target: string): Promise<SaveOutcome> {
    const path = this.root.kind === "dropped" ? this.path : target.trim().replace(/^\/+/, "");
    if (path === "" || this.snap.saving) return "blocked";
    this.update({ saving: true, notice: null });
    try {
      const mine = this.text();
      const saved = await saveFile(this.bridge, this.newId(), this.root, path, mine, null);
      if (path === this.path) {
        this.setBase(mine, saved.disk_revision);
        this.draftBase = null;
        this.deleted = false;
        this.drafts.remove(this.root, this.path);
        this.update({ banner: null, dirty: this.text() !== mine, notice: { text: "Saved", tone: "success" } });
      } else {
        // The buffer now lives at the new path; this editor stays on the deleted one, clean.
        this.baseText = mine;
        this.deleted = false;
        this.draftBase = null;
        this.drafts.remove(this.root, this.path);
        this.update({ dirty: false, notice: { text: `Saved as ${path}`, tone: "success" } });
        this.opts.openPath?.(path);
      }
      return "saved";
    } catch (error) {
      const code = errorCode(error);
      const text = code === "E_REVISION_CONFLICT" ? `${path} already exists; pick another name.` : `Save as failed: ${errorMessage(error)}`;
      this.update({ notice: { text, tone: "danger" } });
      return "error";
    } finally {
      this.update({ saving: false });
    }
  }

  /** Discard: the buffer goes back to the base, and the draft is deleted. */
  revert(): void {
    this.pendingDraft = null;
    this.draftBase = null;
    this.refused = false;
    this.setText(this.baseText);
    this.drafts.remove(this.root, this.path);
    this.update({ dirty: false, banner: this.deleted ? { kind: "deleted" } : null, comparing: false });
  }

  dismissNotice(): void {
    this.update({ notice: null });
  }

  // ---- disk poll --------------------------------------------------------------

  /**
   * One poll tick (the panel calls it at most every 2 s while visible): a clean
   * buffer reloads silently; a dirty one shows "Changed on disk"; a deleted
   * file keeps its buffer and offers Save as.
   */
  async poll(): Promise<void> {
    const s = this.snap;
    if (s.phase === "error" && s.missing === true) return this.open(true);
    if (s.phase !== "ready" || s.saving || s.mode === "binary") return;
    const epoch = this.epoch;
    // Any save, reload, or resolution during an await makes this tick stale.
    const stale = () => this.epoch !== epoch || this.snap.saving;
    let stat: FileStat | undefined;
    try {
      [stat] = await statFiles(this.bridge, this.root, [this.path]);
    } catch {
      return;
    }
    if (stat === undefined || stale()) return;
    if (!stat.exists) {
      if (!this.deleted && this.snap.mode === "edit") this.markDeleted();
      else if (!this.deleted) {
        this.deleted = true;
        this.update({ banner: { kind: "deleted" } });
      }
      return;
    }
    if (this.deleted) {
      this.deleted = false;
      if (this.snap.banner?.kind === "deleted") this.update({ banner: null, dirty: this.text() !== this.baseText });
    }
    const revision = stat.disk_revision;
    if (revision === null || revision === this.baseRevision || revision === this.seenRevision) return;
    const banner = this.snap.banner;
    if (banner?.kind === "conflict" || banner?.kind === "refused") {
      // A showing banner keeps the disk version the user is looking at. Keep
      // mine still targets that version, so a newer write fails the save and
      // re-raises the conflict with the newest text; it is never overwritten unseen.
      this.seenRevision = revision;
      if (banner.kind === "conflict" && revision !== banner.theirsRevision) this.update({ notice: { text: "The file changed again on disk. Keep mine will show you the newest version first.", tone: "warning" } });
      return;
    }
    if (this.snap.mode === "viewer") {
      this.seenRevision = revision;
      await this.loadWindow(this.snap.read?.offset ?? 0);
      return;
    }
    let theirs: FileRead;
    try {
      theirs = await readWholeFile(this.bridge, this.root, this.path);
    } catch {
      return;
    }
    if (stale() || theirs.disk_revision === this.baseRevision) return;
    if (this.pendingDraft !== null && this.text() !== this.baseText) return;
    if (this.text() === this.baseText) {
      const notice = this.snap.notice;
      const generation = this.snap.generation;
      const draft = this.pendingDraft;
      this.applyRead(theirs);
      // A silent reload keeps the view (minimal edits), so the generation does not bump.
      this.update({ generation, notice, banner: draft === null ? null : { kind: "draft", savedAt: draft.saved_at, stale: draft.base_revision !== this.baseRevision } });
      return;
    }
    this.showConflict("disk", toBufferText(theirs.text ?? ""), theirs.disk_revision);
  }

  /** True when closing would lose work. */
  needsCloseConfirm(): boolean {
    if (this.snap.phase !== "ready" || (this.snap.mode !== "edit" && !this.refused)) return false;
    // A deleted file's text exists only in this buffer, so closing it loses work too.
    return this.text() !== this.baseText || this.deleted;
  }
}

export const DRAFT_NOT_KEPT = "Could not keep a recovery draft (too large, or browser storage is full). Save soon.";
