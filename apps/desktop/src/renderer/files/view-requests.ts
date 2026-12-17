// KAI-181: asks an open Markdown panel to switch views. The workbench focuses an existing tab
// instead of reopening it, so "Edit" on a document already open in Reading view must reach that
// panel: the request waits here until the panel (new or open) takes it.
import { rootKey, type FileRoot } from "../workbench/intents.js";

export type RequestedView = "reading" | "live" | "source" | "design";

const pending = new Map<string, RequestedView>();
const listeners = new Set<() => void>();

const keyOf = (root: FileRoot, path: string) => `${rootKey(root)}\n${path}`;

export function requestEditorView(root: FileRoot, path: string, view: RequestedView): void {
  pending.set(keyOf(root, path), view);
  for (const listener of listeners) listener();
}

/** The waiting request for this file, removed as it is taken. */
export function takeEditorViewRequest(root: FileRoot, path: string): RequestedView | null {
  const key = keyOf(root, path);
  const view = pending.get(key) ?? null;
  pending.delete(key);
  return view;
}

export function onEditorViewRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
