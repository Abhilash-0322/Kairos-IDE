// Viewing the mockup never changes its HTML, edit log, or layout viewport.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

type Point = { x: number; y: number };
type Anchor = Point & { clientX: number; clientY: number };
type Pinch = Anchor & { zoom: number };

export function usePreviewNavigation(stage: RefObject<HTMLDivElement | null>, frame: RefObject<HTMLIFrameElement | null>, baseScale: number, canvas: string | null) {
  const [view, setView] = useState({ zoom: 1 });
  // A new orientation or viewport can change the fit scale independently.
  const zoom = Math.max(0.25, Math.min(4 / baseScale, view.zoom));
  const current = useRef(1);
  const pinch = useRef<Pinch | null>(null);
  const pending = useRef<Anchor | null>(null);
  const panRemainder = useRef<Point>({ x: 0, y: 0 });
  const limit = useCallback((value: number) => Math.max(0.25, Math.min(4 / baseScale, value)), [baseScale]);
  useLayoutEffect(() => { current.current = zoom; }, [zoom]);

  useEffect(() => {
    pinch.current = null; pending.current = null;
    panRemainder.current = { x: 0, y: 0 };
    stage.current?.scrollTo(0, 0);
  }, [canvas, stage]);

  const apply = useCallback((value: number, anchor: Anchor) => {
    const next = limit(value);
    pending.current = anchor;
    current.current = next;
    // A fresh view also commits a moving midpoint at an unchanged/clamped
    // scale. Scroll only after React has sized the enlarged frame's wrapper.
    setView({ zoom: next });
  }, [limit]);

  useLayoutEffect(() => {
    const anchor = pending.current, element = frame.current, container = stage.current;
    if (!anchor || !element || !container) return;
    const rect = element.getBoundingClientRect(), outer = container.getBoundingClientRect();
    container.scrollBy(rect.left + anchor.x * baseScale * zoom - outer.left - anchor.clientX,
      rect.top + anchor.y * baseScale * zoom - outer.top - anchor.clientY);
    pending.current = null;
  }, [view, zoom, baseScale, frame, stage]);

  const onMessage = useCallback((msg: Record<string, unknown>) => {
    const container = stage.current, element = frame.current;
    if (!container || !element) return;
    if (msg["type"] === "uc:view-pan") {
      if (typeof msg["dx"] === "number" && Number.isFinite(msg["dx"]) && typeof msg["dy"] === "number" && Number.isFinite(msg["dy"])) {
        const x = Math.max(0, Math.min(container.scrollWidth - container.clientWidth, container.scrollLeft + msg["dx"] + panRemainder.current.x));
        const y = Math.max(0, Math.min(container.scrollHeight - container.clientHeight, container.scrollTop + msg["dy"] + panRemainder.current.y));
        container.scrollTo({ left: x, top: y, behavior: "instant" });
        panRemainder.current = { x: x - container.scrollLeft, y: y - container.scrollTop };
      }
      return;
    }
    if (msg["type"] !== "uc:view-gesture") return;
    if (msg["phase"] === "end") { pinch.current = null; return; }
    if (msg["phase"] === "start" && typeof msg["x"] === "number" && Number.isFinite(msg["x"]) && typeof msg["y"] === "number" && Number.isFinite(msg["y"])) {
      panRemainder.current = { x: 0, y: 0 };
      const rect = element.getBoundingClientRect(), outer = container.getBoundingClientRect();
      pinch.current = { x: msg["x"], y: msg["y"], zoom: current.current,
        clientX: rect.left + msg["x"] * baseScale * current.current - outer.left,
        clientY: rect.top + msg["y"] * baseScale * current.current - outer.top };
    } else if (msg["phase"] === "move" && pinch.current !== null) {
      const ratio = msg["scale"], dx = msg["dx"], dy = msg["dy"];
      if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 || typeof dx !== "number" || !Number.isFinite(dx) || typeof dy !== "number" || !Number.isFinite(dy)) return;
      const start = pinch.current;
      apply(start.zoom * ratio, { ...start, clientX: start.clientX + dx, clientY: start.clientY + dy });
    }
  }, [stage, frame, baseScale, apply]);

  const zoomBy = useCallback((factor: number) => {
    const container = stage.current, element = frame.current;
    if (!container || !element) return;
    const rect = element.getBoundingClientRect(), outer = container.getBoundingClientRect();
    const clientX = container.clientWidth / 2, clientY = container.clientHeight / 2;
    apply(current.current * factor, { x: (outer.left + clientX - rect.left) / (baseScale * current.current), y: (outer.top + clientY - rect.top) / (baseScale * current.current), clientX, clientY });
  }, [stage, frame, apply, baseScale]);

  const fit = useCallback(() => {
    pinch.current = null; pending.current = null; current.current = 1; setView({ zoom: 1 });
    panRemainder.current = { x: 0, y: 0 };
    stage.current?.scrollTo(0, 0);
  }, [stage]);
  return { zoom, onMessage, zoomBy, fit };
}
