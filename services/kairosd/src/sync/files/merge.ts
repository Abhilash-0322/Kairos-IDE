// M21 section 7 merging (criterion M21-C6), pure: no I/O. Never discards a version.
//
// The reconciler calls `decide` for one file with three hashes: what this host's disk holds, the
// version this host last synced, and the manifest's winning version. Only when both sides changed
// does it fetch the bytes and call `mergeVersions`:
//   1. Appended text: both versions start with a common base (as agent-log.md and data.md grow).
//      The result is the base, then each side's appended text in HLC order.
//   2. Anything else: the later HLC keeps the path and the other version becomes a conflict copy.

export interface Side {
  bytes: Buffer;
  hlc: string;
}

export type MergeResult =
  | { kind: "append"; bytes: Buffer; base: Buffer }
  | { kind: "conflict"; keep: "local" | "remote" };

const startsWith = (bytes: Buffer, prefix: Buffer): boolean => bytes.length >= prefix.length && bytes.subarray(0, prefix.length).equals(prefix);

/** Text that is safe to splice: valid UTF-8 with no NUL bytes. */
export function isText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Merges two concurrent versions. `bases` are candidate common ancestors; a candidate qualifies when
 * both versions start with it and both are text, and the longest qualifying one is used (R3 M3: a
 * shorter base would count text both sides already share as appended twice). Appended parts are joined in HLC
 * order (local first on a tie, which cannot happen across hosts: an HLC names its host). A part that
 * does not end with a newline gets one before the next part, so lines never run together.
 */
export function mergeVersions(local: Side, remote: Side, bases: (Buffer | null)[], options: { text: boolean }): MergeResult {
  if (local.bytes.equals(remote.bytes)) return { kind: "append", bytes: local.bytes, base: local.bytes };
  if (options.text && isText(local.bytes) && isText(remote.bytes)) {
    const qualifying = bases.filter((b): b is Buffer => b !== null && startsWith(local.bytes, b) && startsWith(remote.bytes, b)).sort((a, b) => b.length - a.length);
    for (const base of qualifying.slice(0, 1)) {
      const parts = [
        { hlc: local.hlc, tail: local.bytes.subarray(base.length) },
        { hlc: remote.hlc, tail: remote.bytes.subarray(base.length) },
      ].sort((a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0));
      // One side may be the base itself: then the other side's version is the merge.
      if (parts[0]!.tail.length === 0) return { kind: "append", bytes: Buffer.concat([base, parts[1]!.tail]), base };
      if (parts[1]!.tail.length === 0) return { kind: "append", bytes: Buffer.concat([base, parts[0]!.tail]), base };
      // Both appended the same text (one host already merged it): keep it once.
      if (parts[0]!.tail.equals(parts[1]!.tail)) return { kind: "append", bytes: Buffer.concat([base, parts[0]!.tail]), base };
      const first = parts[0]!.tail;
      const joiner = first[first.length - 1] === 0x0a ? Buffer.alloc(0) : Buffer.from("\n");
      return { kind: "append", bytes: Buffer.concat([base, first, joiner, parts[1]!.tail]), base };
    }
  }
  return { kind: "conflict", keep: local.hlc > remote.hlc ? "local" : "remote" };
}

/** What the reconciler knows about one file, as hashes (null: no file / deleted). */
export interface FileState {
  /** This host's disk now. */
  disk: string | null;
  /** The manifest version this host's disk matched at the last reconcile. */
  synced: string | null;
  /** Whether that synced version was recorded by this host (its origin is this host). */
  syncedHere: boolean;
  /** Whether the manifest knows this file at all. */
  known: boolean;
  /** The manifest's current (winning) version. */
  manifest: string | null;
  /** The parent the manifest's version was made on. */
  manifestBase: string | null;
  manifestDeleted: boolean;
}

export type Decision =
  /** Disk already holds the manifest's version: only record that this host is in step. */
  | { action: "in_step" }
  /** Disk changed and the manifest did not: record a local change (base = synced). */
  | { action: "record_local" }
  /** The manifest moved on from what this host had, and this host has nothing of its own to keep. */
  | { action: "take_remote" }
  /** Both changed: fetch the remote bytes and merge. `localUnrecorded`: the local side is an edit not yet in the manifest. */
  | { action: "merge"; localUnrecorded: boolean }
  /** The manifest deleted the file and this host's disk is unchanged: delete it here. */
  | { action: "delete_local" };

/**
 * The reconcile rule for one file. It reads state, not change events, so it is idempotent and
 * order-free: running it again after any crash gives the same answer for the same disk and rows.
 *
 * Only one host merges a concurrent pair: the one whose own recorded version lost the manifest (or
 * whose disk holds an edit not yet recorded). A host that merely relayed the losing version takes
 * the winner and waits; the author's merge reaches it as an ordinary later change.
 */
export function decide(s: FileState): Decision {
  const manifest = s.manifestDeleted ? null : s.manifest;
  if (!s.known) return s.disk === null ? { action: "in_step" } : { action: "record_local" };
  if (s.disk === manifest) return { action: "in_step" };
  const localEdit = s.disk !== s.synced;
  if (!localEdit) {
    // Disk is exactly what this host last synced; the manifest moved on.
    const descends = s.manifestBase === s.synced || !s.syncedHere || s.synced === null;
    // A delete made on top of this host's own newer edit loses: the edit is recorded again.
    if (manifest === null) return descends ? { action: "delete_local" } : { action: "record_local" };
    if (descends) return { action: "take_remote" };
    return { action: "merge", localUnrecorded: false };
  }
  // Disk differs from what this host last synced.
  if (manifest === s.synced) return { action: "record_local" };
  // An edit (or a delete) here, and the manifest moved too.
  if (s.disk === null) {
    // Deleted here while the other side changed it: the edit wins, nothing is lost.
    return manifest === null ? { action: "in_step" } : { action: "take_remote" };
  }
  if (manifest === null) return { action: "record_local" }; // Edited here, deleted there: the edit wins.
  return { action: "merge", localUnrecorded: true };
}
