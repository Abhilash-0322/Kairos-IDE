// KAI-348: clipboard image paste helpers shared by Task creation, Chat mode (ChatView and QChat),
// and Terminal mode (TerminalView). Pure extraction and save helpers stay decoupled from React so
// node:test exercises them directly; pasted images save through the desktop shell (drops.rs
// `clipboard_image_save`) and land as paths via the exact same KAI-174 helpers as dragged files.
import { useCallback, useContext, useLayoutEffect, useRef, type ClipboardEvent as ReactClipboardEvent } from "react";
import { BridgeContext, type DroppedFile } from "../bridge.js";
import { insertDrop } from "./text.js";

/** Raster image extensions recognized when a clipboard File lacks a specific image/* MIME type. */
const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|tiff?|bmp)$/iu;

/** Minimal DataTransferItem shape (tests pass plain fakes). */
export type ClipboardItemLike = {
  kind: string;
  type: string;
  getAsFile(): File | null;
};

/** Minimal DataTransfer shape (tests pass plain fakes). */
export type ClipboardDataLike = {
  items?: ArrayLike<ClipboardItemLike> | null;
  files?: ArrayLike<File> | null;
  getData?(format: string): string;
};

export type ClipboardImage = {
  file: Pick<File, "name" | "type" | "arrayBuffer">;
  mediaType: string;
};

function isSupportedImageFile(file: { name: string; type: string }, itemType = ""): boolean {
  const mime = (file.type || itemType).trim().toLowerCase();
  if (mime === "image/svg+xml") return false;
  if (mime.startsWith("image/")) return true;
  if (mime === "" || mime === "application/octet-stream") return IMAGE_EXTENSIONS.test(file.name);
  return false;
}

function isOnlyFileNames(plainText: string, files: readonly { name: string }[]): boolean {
  const trimmed = plainText.trim();
  if (trimmed === "") return true;
  const names = new Set(files.map((f) => f.name.trim()).filter((n) => n !== ""));
  if (names.size === 0) return false;
  return trimmed.split(/\r?\n/u).every((line) => {
    const clean = line.trim();
    return clean === "" || names.has(clean);
  });
}

/**
 * Extracts clipboard image files synchronously from a paste event's `clipboardData`.
 *
 * - Reads `items` first (avoiding duplicates with `files` in WebKit/Chromium), falling back to `files`.
 * - Ignores SVG and non-image files.
 * - Leaves mixed text+image pastes alone so copying prose containing an `<img>` still pastes the text,
 *   while still intercepting Finder Cmd+C on image files (where `text/plain` is only the filename(s)).
 */
export function clipboardImages(data: ClipboardDataLike | null | undefined): ClipboardImage[] {
  if (data === null || data === undefined) return [];
  const extracted: ClipboardImage[] = [];
  const items = data.items;
  if (items !== null && items !== undefined) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item === undefined || item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file === null || !isSupportedImageFile(file, item.type)) continue;
      extracted.push({ file, mediaType: (file.type || item.type).trim().toLowerCase() });
    }
  }
  if (extracted.length === 0 && data.files !== null && data.files !== undefined) {
    for (let i = 0; i < data.files.length; i += 1) {
      const file = data.files[i];
      if (file === undefined || !isSupportedImageFile(file)) continue;
      extracted.push({ file, mediaType: file.type.trim().toLowerCase() });
    }
  }
  if (extracted.length === 0) return [];
  const plain = data.getData?.("text/plain") ?? "";
  if (!isOnlyFileNames(plain, extracted.map((e) => e.file))) return [];
  return extracted;
}

export type SaveClipboardImage = (bytes: Uint8Array, mediaType?: string) => Promise<DroppedFile>;

/** Reads and saves each extracted clipboard image sequentially in paste order. */
export async function saveClipboardImages(
  images: readonly ClipboardImage[],
  save: SaveClipboardImage,
): Promise<DroppedFile[]> {
  const saved: DroppedFile[] = [];
  for (const image of images) {
    const buffer = await image.file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    saved.push(await save(bytes, image.mediaType === "" ? undefined : image.mediaType));
  }
  return saved;
}

/**
 * Inserts `text` into a controlled field using its live DOM value (when still mounted), so characters
 * typed while an async clipboard save finishes are never overwritten by a stale React closure.
 */
export function insertIntoLiveField(
  field: HTMLTextAreaElement | HTMLInputElement | null,
  fallbackValue: string,
  setValue: (next: string) => void,
  text: string,
): void {
  const connected = field !== null && field.isConnected;
  const value = connected ? field.value : fallbackValue;
  const focused = connected && typeof document !== "undefined" && document.activeElement === field;
  const next = insertDrop({
    value,
    selectionStart: connected ? field.selectionStart : null,
    selectionEnd: connected ? field.selectionEnd : null,
    focused,
  }, text);
  setValue(next.value);
  if (!connected || typeof requestAnimationFrame === "undefined") return;
  requestAnimationFrame(() => {
    if (!field.isConnected) return;
    field.focus();
    field.setSelectionRange(next.caret, next.caret);
  });
}

export type ImagePasteOptions = {
  /** False refuses interception (read-only or disabled composer). Default true. */
  enabled?: () => boolean;
  /** Called with the saved files once every pasted image is on disk. */
  onFiles: (files: DroppedFile[]) => void;
  /** Called when saving fails or the host does not support clipboard images. */
  onError?: (message: string) => void;
};

/** React `onPaste` handler that intercepts clipboard images and leaves normal text paste untouched. */
export function useClipboardImagePaste(options: ImagePasteOptions): (event: ReactClipboardEvent<HTMLElement>) => void {
  const bridge = useContext(BridgeContext);
  const latest = useRef(options);
  useLayoutEffect(() => { latest.current = options; });
  return useCallback((event: ReactClipboardEvent<HTMLElement>) => {
    if (latest.current.enabled?.() === false) return;
    const images = clipboardImages(event.clipboardData);
    if (images.length === 0) return;
    const save = bridge?.drops?.saveClipboardImage;
    if (save === undefined) {
      event.preventDefault();
      latest.current.onError?.("Pasting images is not supported on this host.");
      return;
    }
    event.preventDefault();
    void saveClipboardImages(images, save).then(
      (files) => { if (files.length > 0) latest.current.onFiles(files); },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : "Could not paste image.";
        latest.current.onError?.(message);
      },
    );
  }, [bridge]);
}
