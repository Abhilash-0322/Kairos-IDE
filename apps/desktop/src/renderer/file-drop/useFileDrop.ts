// KAI-174: React's way into the drop router (router.ts). One router per window listens to the
// bridge's file drags from the first zone on; each `useFileDropZone` registers its element while
// mounted and reads its handler from a ref, so re-renders never re-register. Hosts without drops
// (the phone, a browser, the compact queue's tests) register nothing.
import { useContext, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { BridgeContext, type DroppedFile, type FileDropHost } from "../bridge.js";
import { DropRouter, type DropHighlight, type DropZone } from "./router.js";
import { insertDrop } from "./text.js";

const routers = new WeakMap<FileDropHost, DropRouter>();

/** A fixed box over the hovered zone with a label pill (file-drop.css); it ignores the pointer. */
export function overlayHighlight(doc: Document): DropHighlight {
  let box: HTMLDivElement | null = null;
  return {
    show(rect, label) {
      if (box === null || !box.isConnected) {
        box = doc.createElement("div");
        box.className = "file-drop-overlay";
        box.setAttribute("aria-hidden", "true");
        box.appendChild(doc.createElement("span"));
        doc.body.appendChild(box);
      }
      box.style.left = `${rect.left}px`;
      box.style.top = `${rect.top}px`;
      box.style.width = `${rect.width}px`;
      box.style.height = `${rect.height}px`;
      box.firstElementChild!.textContent = label;
      box.hidden = false;
    },
    hide() {
      if (box !== null) box.hidden = true;
    },
  };
}

/** The window's router for `host`, listening from its first use. */
export function dropRouterFor(host: FileDropHost, doc: Document = document): DropRouter {
  let router = routers.get(host);
  if (router === undefined) {
    const made = new DropRouter(doc, doc.documentElement, overlayHighlight(doc));
    host.onDrag((message) => made.handle(message));
    routers.set(host, made);
    router = made;
  }
  return router;
}

/** Makes `ref`'s element a drop zone while mounted and `zone` is not null. */
export function useFileDropZone(ref: RefObject<HTMLElement | null>, zone: DropZone | null): void {
  const bridge = useContext(BridgeContext);
  const latest = useRef(zone);
  // Updated after each commit, not during render; drags arrive as later events.
  useLayoutEffect(() => { latest.current = zone; });
  const enabled = zone !== null;
  useEffect(() => {
    const element = ref.current;
    const host = bridge?.drops;
    if (!enabled || element === null || host === undefined || typeof document === "undefined") return;
    return dropRouterFor(host).register(element, {
      get label() { return latest.current?.label ?? ""; },
      accepts: () => latest.current !== null && (latest.current.accepts?.() ?? true),
      onDrop: (files) => latest.current?.onDrop(files),
    });
  }, [bridge, ref, enabled]);
}

/**
 * Inserts `text` into a controlled text field at its caret (the end when it lacks focus) through
 * `setValue`, then focuses it with the caret after the insertion once React has rendered it.
 */
export function insertIntoField(field: HTMLTextAreaElement | HTMLInputElement | null, value: string, setValue: (next: string) => void, text: string): void {
  const focused = field !== null && typeof document !== "undefined" && document.activeElement === field;
  const next = insertDrop({ value, selectionStart: field?.selectionStart ?? null, selectionEnd: field?.selectionEnd ?? null, focused }, text);
  setValue(next.value);
  if (field === null || typeof requestAnimationFrame === "undefined") return;
  requestAnimationFrame(() => {
    if (!field.isConnected) return;
    field.focus();
    field.setSelectionRange(next.caret, next.caret);
  });
}

export type { DroppedFile };
