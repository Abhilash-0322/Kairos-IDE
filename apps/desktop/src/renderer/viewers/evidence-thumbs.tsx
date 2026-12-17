// KAI-122 lane H (criterion 10, item 6): small thumbnails on the Evidence tab's image rows.
// Bounded on every axis: only images of at most THUMB_MAX_BYTES, only once a row scrolls near
// view, at most THUMB_CONCURRENCY reads at a time, each shrunk to a THUMB_PX canvas and kept as
// a small PNG data URL in an LRU of THUMB_CACHE entries (the full image is dropped at once).
// An older kairosd without file.read_bytes turns thumbnails off for the panel: rows keep their icon.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { KairosBridge } from "../bridge.js";
import { readWholeBytes } from "../api/files.js";
import { rootKey, type FileRoot } from "../workbench/intents.js";
import { dataUrl } from "./file-bytes.js";
import { isMissingService } from "./service-note.js";

export const THUMB_MAX_BYTES = 4 * 1024 * 1024;
export const THUMB_PX = 40;
export const THUMB_CONCURRENCY = 2;
export const THUMB_CACHE = 300;
const THUMB_EXT = /\.(png|jpe?g|gif|webp)$/i;

export type ThumbSource = (path: string, size: number | null, mtimeMs: number | null) => Promise<string | null>;

/** Whether a row gets a thumbnail at all: a raster image small enough to read. */
export function wantsThumb(path: string, size: number | null): boolean {
  return THUMB_EXT.test(path) && size !== null && size > 0 && size <= THUMB_MAX_BYTES;
}

const cache = new Map<string, string | null>();
function remember(key: string, value: string | null): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > THUMB_CACHE) cache.delete(cache.keys().next().value!);
}

/** Test seam. */
export function thumbCacheSize(): number {
  return cache.size;
}

/** A tiny queue: at most `limit` tasks run at once, in arrival order. */
export function limiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return <T,>(task: () => Promise<T>) => new Promise<T>((resolve, reject) => {
    const start = () => {
      running += 1;
      task().then(resolve, reject).finally(() => {
        running -= 1;
        waiting.shift()?.();
      });
    };
    if (running < limit) start();
    else waiting.push(start);
  });
}

/** Shrinks an image URL to a THUMB_PX box on a canvas; null when it does not decode. */
export function shrink(url: string): Promise<string | null> {
  if (typeof Image === "undefined" || typeof document === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, THUMB_PX * 2 / Math.max(img.naturalWidth, img.naturalHeight, 1));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext("2d");
      if (ctx === null) { resolve(null); return; }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      try { resolve(canvas.toDataURL("image/png")); } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/** The thumbnail source for one task folder. It stops asking after the service says it lacks the read. */
export function thumbSource(bridge: KairosBridge, root: FileRoot, opts: { shrinkImage?: (url: string) => Promise<string | null> } = {}): ThumbSource {
  const run = limiter(THUMB_CONCURRENCY);
  const shrinkImage = opts.shrinkImage ?? shrink;
  let off = false;
  return async (path, size, mtimeMs) => {
    if (off || !wantsThumb(path, size)) return null;
    const key = `${rootKey(root)}\u0000${path}\u0000${size}\u0000${mtimeMs}`;
    if (cache.has(key)) return cache.get(key)!;
    try {
      const thumb = await run(async () => {
        if (off) return null;
        const file = await readWholeBytes(bridge, root, path, { maxBytes: THUMB_MAX_BYTES });
        if (file.data === null || !file.media_type.startsWith("image/")) return null;
        return shrinkImage(dataUrl(file.media_type, file.data));
      });
      remember(key, thumb);
      return thumb;
    } catch (error) {
      if (isMissingService(error)) off = true;
      return null;
    }
  };
}

/** The row's leading picture: the thumbnail once loaded (when the row is near view), else `fallback`. */
export function EvidenceThumb(props: { path: string; size: number | null; mtimeMs: number | null; source: ThumbSource; fallback: ReactNode }) {
  const holder = useRef<HTMLSpanElement | null>(null);
  const { path, size, mtimeMs, source } = props;
  const key = `${path}\u0000${size}\u0000${mtimeMs}`;
  const [loaded, setLoaded] = useState<{ key: string; url: string | null } | null>(null);
  const thumb = loaded !== null && loaded.key === key ? loaded.url : null;
  useEffect(() => {
    const el = holder.current;
    if (el === null || !wantsThumb(path, size)) return;
    const run = { live: true };
    const load = () => { void source(path, size, mtimeMs).then((url) => { if (run.live) setLoaded({ key, url }); }); };
    if (typeof IntersectionObserver === "undefined") { load(); return () => { run.live = false; }; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { observer.disconnect(); load(); }
    }, { rootMargin: "200px 0px" });
    observer.observe(el);
    return () => { run.live = false; observer.disconnect(); };
  }, [path, size, mtimeMs, source, key]);
  return (
    <span ref={holder} className={thumb === null ? "viewer-ev-thumb-slot" : "viewer-ev-thumb-slot loaded"}>
      {thumb === null ? props.fallback : <img className="viewer-ev-thumb" src={thumb} alt="" draggable={false} />}
    </span>
  );
}
