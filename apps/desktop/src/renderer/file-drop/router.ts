// KAI-174: routes a file drag from the OS to the drop zone under the pointer. The Rust shell
// reports the drag (enter, over, drop, leave) in CSS pixels of the page (src-tauri/src/drops.rs);
// the page itself never sees OS file drags, because Tauri's native handler takes them first.
// Zones register an element: the innermost registered element under the pointer whose zone
// accepts the drag wins, so a terminal inside Review's workbench takes the drop before Review.
// The hovered zone's element carries `data-drop-over` until the drag leaves it, drops, or is
// cancelled, and a highlight (a fixed overlay in useFileDrop.ts, styled in file-drop.css) covers
// its box with a label saying what a drop there does. The overlay ignores the pointer, so hit
// testing never finds it, and it never changes the zone's own layout.
import type { DroppedFile, DropMessage } from "../bridge.js";

export type DropZone = {
  /** What a drop here does, shown on the zone while a file hovers it ("Insert path"). */
  label: string;
  /** False refuses the drag (a disabled composer); the next zone out is tried. Default true. */
  accepts?: () => boolean;
  onDrop(files: DroppedFile[]): void;
};

/** The part of `document` the router uses (tests pass a fake). */
export type HitTester = { elementFromPoint(x: number, y: number): Element | null };

/** Draws the hovered zone; null hides it. */
export type DropHighlight = { show(box: { left: number; top: number; width: number; height: number }, label: string): void; hide(): void };

export const DROP_OVER_ATTR = "data-drop-over";
/** Set on the root element while a file drag is over the window. */
export const FILE_DRAG_ATTR = "data-file-drag";

export class DropRouter {
  private readonly zones = new Map<Element, DropZone>();
  private hovered: Element | null = null;
  private dragging = false;
  private readonly hit: HitTester;
  private readonly root: Element | null;
  private readonly highlight: DropHighlight | null;

  constructor(hit: HitTester, root: Element | null = null, highlight: DropHighlight | null = null) {
    this.hit = hit;
    this.root = root;
    this.highlight = highlight;
  }

  /** Registers `element` as a zone; the returned function removes it. */
  register(element: Element, zone: DropZone): () => void {
    this.zones.set(element, zone);
    return () => {
      if (this.zones.get(element) !== zone) return;
      this.zones.delete(element);
      if (this.hovered === element) this.hover(null);
    };
  }

  get size(): number {
    return this.zones.size;
  }

  /** The innermost accepting zone at (x, y), or null. */
  zoneAt(x: number, y: number): { element: Element; zone: DropZone } | null {
    for (let el: Element | null = this.hit.elementFromPoint(x, y); el !== null; el = el.parentElement) {
      const zone = this.zones.get(el);
      if (zone !== undefined && (zone.accepts?.() ?? true)) return { element: el, zone };
    }
    return null;
  }

  handle(message: DropMessage): void {
    switch (message.kind) {
      case "enter":
      case "over": {
        this.drag(true);
        this.hover(this.zoneAt(message.x, message.y)?.element ?? null);
        // Redrawn on every move: a zone may scroll or resize under a held drag.
        if (this.hovered !== null) this.highlight?.show(this.hovered.getBoundingClientRect(), this.zones.get(this.hovered)?.label ?? "");
        return;
      }
      case "drop": {
        const target = this.zoneAt(message.x, message.y);
        this.hover(null);
        this.drag(false);
        if (target !== null && message.files.length > 0) target.zone.onDrop(message.files);
        return;
      }
      case "leave": {
        this.hover(null);
        this.drag(false);
        return;
      }
    }
  }

  private drag(on: boolean): void {
    if (this.dragging === on) return;
    this.dragging = on;
    if (on) this.root?.setAttribute(FILE_DRAG_ATTR, "");
    else this.root?.removeAttribute(FILE_DRAG_ATTR);
  }

  private hover(element: Element | null): void {
    if (this.hovered === element) return;
    this.hovered?.removeAttribute(DROP_OVER_ATTR);
    this.hovered = element;
    if (element === null) { this.highlight?.hide(); return; }
    element.setAttribute(DROP_OVER_ATTR, "");
  }
}
