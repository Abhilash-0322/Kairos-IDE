// KAI-122 lane H: the bytes behind a binary view, outside React. One load per (root, path,
// disk_revision): switching views (Image, Info) or re-rendering reuses the last few files, and a
// new revision (the panel's 2 s stat poll saw a change) loads again. The cache is bounded by entry
// count and bytes, so a review session that opens many screenshots never holds them all.
// React never holds the bytes (M15-C2): views get the file's facts and, for images, a data: URL
// string; a PDF view gets a loader (PdfSource) its effect calls, and holds the opened document.
import { useEffect, useState } from "react";
import type { KairosBridge } from "../bridge.js";
import { readWholeBytes, type FileBytes } from "../api/files.js";
import { rootKey, type FileRoot } from "../workbench/intents.js";
import { isMissingService } from "./service-note.js";

export const BYTES_CACHE_ENTRIES = 6;
export const BYTES_CACHE_MAX = 64 * 1024 * 1024;

/** A loaded file's facts, without its bytes. */
export type FileMeta = { path: string; size: number; media_type: string; disk_revision: string | null };

export type BytesState =
  | { phase: "loading" }
  /** `url` is a data: URL when the hook was asked for one and the file is an image. */
  | { phase: "ready"; file: FileMeta; url: string | null }
  | { phase: "too_large"; size: number }
  | { phase: "unsupported" }
  | { phase: "error"; message: string };

type Entry = { key: string; promise: Promise<FileBytes>; size: number };
const cache: Entry[] = [];

export function bytesKey(root: FileRoot, path: string, revision: string | null): string {
  return `${rootKey(root)}\u0000${path}\u0000${revision ?? ""}`;
}

/** Test seam. */
export function clearBytesCache(): void {
  cache.length = 0;
}

export function bytesCacheSize(): number {
  return cache.length;
}

/** The file's bytes, from the cache when this revision was read before. A failed read is not kept. */
export function loadBytes(bridge: KairosBridge, root: FileRoot, path: string, revision: string | null): Promise<FileBytes> {
  const key = bytesKey(root, path, revision);
  const at = cache.findIndex((e) => e.key === key);
  if (at !== -1) {
    const [hit] = cache.splice(at, 1);
    cache.push(hit!);
    return hit!.promise;
  }
  const entry: Entry = { key, size: 0, promise: readWholeBytes(bridge, root, path) };
  cache.push(entry);
  entry.promise.then((file) => {
    entry.size = file.data?.length ?? 0;
    trim();
  }, () => {
    const i = cache.indexOf(entry);
    if (i !== -1) cache.splice(i, 1);
  });
  trim();
  return entry.promise;
}

function trim(): void {
  let total = cache.reduce((sum, e) => sum + e.size, 0);
  while (cache.length > 1 && (cache.length > BYTES_CACHE_ENTRIES || total > BYTES_CACHE_MAX)) {
    total -= cache.shift()!.size;
  }
}

export function bytesStateOf(error: unknown): BytesState {
  if (isMissingService(error)) return { phase: "unsupported" };
  const e = error as { message?: unknown } | null;
  return { phase: "error", message: typeof e?.message === "string" ? e.message : String(error) };
}

const metaOf = (file: FileBytes): FileMeta => ({ path: file.path, size: file.size, media_type: file.media_type, disk_revision: file.disk_revision });

/**
 * React binding: `path` at `revision` read once (loadBytes), re-read when either changes. The
 * state carries the file's facts and, with `{ url: true }`, an image's data: URL; never bytes.
 */
export function useFileBytes(bridge: KairosBridge, root: FileRoot, path: string, revision: string | null, opts: { url?: boolean } = {}): BytesState {
  const wantUrl = opts.url === true;
  const key = bytesKey(root, path, revision);
  const [held, setHeld] = useState<{ key: string; state: BytesState } | null>(null);
  useEffect(() => {
    const run = { live: true };
    loadBytes(bridge, root, path, revision).then(
      (file) => {
        if (!run.live) return;
        const url = wantUrl && file.data !== null && file.media_type.startsWith("image/") ? dataUrl(file.media_type, file.data) : null;
        setHeld({ key, state: file.too_large ? { phase: "too_large", size: file.size } : { phase: "ready", file: metaOf(file), url } });
      },
      (error: unknown) => { if (run.live) setHeld({ key, state: bytesStateOf(error) }); },
    );
    return () => { run.live = false; };
  }, [bridge, root, path, revision, key, wantUrl]);
  if (held === null) return { phase: "loading" };
  if (held.key === key) return held.state;
  // A new revision is loading: the last good bytes stay on screen until it lands.
  return held.state.phase === "ready" ? held.state : { phase: "loading" };
}

const encoder64 = (bytes: Uint8Array): string => {
  const native = (bytes as unknown as { toBase64?: () => string }).toBase64;
  if (typeof native === "function") return native.call(bytes);
  let out = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(out);
};

/** A data: URL for an image (the app CSP allows img-src data:, not blob:). */
export function dataUrl(mediaType: string, bytes: Uint8Array): string {
  return `data:${mediaType};base64,${encoder64(bytes)}`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
