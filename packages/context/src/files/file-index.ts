// The path-and-hash index (M6 section 8). The database indexes, it never owns authored content.
// Rows are only ever upserted: a missing file keeps its row.

import type { FileScope } from "./layout.js";
import type { IndexRow } from "./reconcile.js";

/**
 * One present scope file's fact lines from a rescan (M6 section 2 placement index, `scoped_data`).
 * `targetId` is "user" for the user scope. `sha256` is the hash of the read the lines came from.
 */
export interface ScopeFacts {
  path: string;
  scope: FileScope;
  targetId: string;
  sha256: string;
  facts: string[];
}

export interface FileIndex {
  all(): Promise<IndexRow[]>;
  /**
   * Stores `rows`, then brings the fact index in line with `facts` (every present scope file of the
   * rescan) in the same transaction. A file absent from `facts` keeps its fact rows, as its path row
   * survives while the file is missing.
   */
  upsert(rows: IndexRow[], facts?: readonly ScopeFacts[]): Promise<void>;
}

/** In-memory index for tests and the drill. The storage-backed index has the same contract. */
export class MemoryFileIndex implements FileIndex {
  readonly #rows = new Map<string, IndexRow>();
  readonly #facts = new Map<string, string[]>();

  async all(): Promise<IndexRow[]> {
    return [...this.#rows.values()].map((row) => ({ ...row, flags: [...row.flags] })).sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async upsert(rows: IndexRow[], facts: readonly ScopeFacts[] = []): Promise<void> {
    for (const row of rows) {
      this.#rows.set(row.path, { ...row, flags: [...row.flags] });
    }
    for (const file of facts) {
      if (this.#rows.has(file.path)) this.#facts.set(file.path, [...file.facts]);
    }
  }

  /** The indexed fact lines of one scope file, in file order. */
  facts(path: string): string[] {
    return [...(this.#facts.get(path) ?? [])];
  }

  /** Test seam: forget everything, as if the database were rebuilt. */
  clear(): void {
    this.#rows.clear();
    this.#facts.clear();
  }
}
