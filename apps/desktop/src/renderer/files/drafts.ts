// KAI-091 Lane 5 (M17 draft recovery, interim): unsaved buffers kept in
// localStorage, keyed by root, path, and the disk revision the edit started
// from. M17 wants service-owned draft files (they survive a renderer profile
// reset); that needs a kairosd draft API, so this store is the interim and
// keeps the same keys. A draft is deleted after its save reaches disk or the
// user discards it. Storage failures (quota, private mode) never throw.
import { rootKey, type FileRoot } from "../workbench/intents.js";

export type Draft = { root_key: string; path: string; base_revision: string | null; text: string; saved_at: number };

/** The slice of the Web Storage API the store needs (tests pass a Map-backed fake). */
export type DraftStorage = {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

const PREFIX = "kairos.draft.v1";

/** Drafts above this many UTF-16 code units are not kept (localStorage holds about 5 MB per origin). */
export const DRAFT_MAX_CHARS = 1_500_000;

const prefixFor = (root: FileRoot, path: string) => `${PREFIX}|${encodeURIComponent(rootKey(root))}|${encodeURIComponent(path)}|`;

export function draftKey(root: FileRoot, path: string, baseRevision: string | null): string {
  return `${prefixFor(root, path)}${encodeURIComponent(baseRevision ?? "new")}`;
}

export class DraftStore {
  private readonly storage: DraftStorage | null;
  constructor(storage: DraftStorage | null) {
    this.storage = storage;
  }

  /** The store over window.localStorage, or a no-op store when it is unavailable. */
  static browser(): DraftStore {
    try {
      return new DraftStore(typeof localStorage === "undefined" ? null : localStorage);
    } catch {
      return new DraftStore(null);
    }
  }

  private keysFor(root: FileRoot, path: string): string[] {
    if (this.storage === null) return [];
    const prefix = prefixFor(root, path);
    const keys: string[] = [];
    try {
      for (let i = 0; i < this.storage.length; i += 1) {
        const key = this.storage.key(i);
        if (key !== null && key.startsWith(prefix)) keys.push(key);
      }
    } catch {
      return [];
    }
    return keys;
  }

  /** Keeps one draft per root and path: writing a new base revision replaces older ones. Returns false when it was not kept. */
  put(root: FileRoot, path: string, baseRevision: string | null, text: string, now = Date.now()): boolean {
    if (this.storage === null) return false;
    const key = draftKey(root, path, baseRevision);
    if (text.length > DRAFT_MAX_CHARS) {
      this.remove(root, path);
      return false;
    }
    const draft: Draft = { root_key: rootKey(root), path, base_revision: baseRevision, text, saved_at: now };
    try {
      this.storage.setItem(key, JSON.stringify(draft));
    } catch {
      return false;
    }
    for (const other of this.keysFor(root, path)) if (other !== key) this.safeRemove(other);
    return true;
  }

  /** The newest draft for root and path, whatever its base revision. */
  find(root: FileRoot, path: string): Draft | null {
    let best: Draft | null = null;
    for (const key of this.keysFor(root, path)) {
      try {
        const raw = this.storage!.getItem(key);
        if (raw === null) continue;
        const draft = JSON.parse(raw) as Draft;
        if (typeof draft.text !== "string") continue;
        if (best === null || draft.saved_at > best.saved_at) best = draft;
      } catch {
        continue;
      }
    }
    return best;
  }

  /** Deletes every draft for root and path. */
  remove(root: FileRoot, path: string): void {
    for (const key of this.keysFor(root, path)) this.safeRemove(key);
  }

  private safeRemove(key: string): void {
    try {
      this.storage?.removeItem(key);
    } catch {
      // A failed delete leaves a stale draft, which the next restore offer shows and discard clears.
    }
  }
}

/** A Map-backed DraftStorage for tests and for environments without localStorage. */
export class MemoryStorage implements DraftStorage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}
