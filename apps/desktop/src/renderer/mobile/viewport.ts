// The phone's visible area above the on-screen keyboard (KAI-094 lane D round 3).
// iOS shrinks the visual viewport when the keyboard opens but keeps the layout
// viewport, so a full-screen sheet would leave its Create button under the
// keyboard. This mirrors the visual viewport into two CSS variables that the
// phone's sheets size themselves by (mobile.css, `.m-shell .fq-sheet-backdrop`).

/** The parts of window.visualViewport this reads. */
export type VisualViewportLike = {
  readonly height: number;
  readonly offsetTop: number;
  addEventListener(type: "resize" | "scroll", listener: () => void): void;
  removeEventListener(type: "resize" | "scroll", listener: () => void): void;
};

/** Keeps `--m-viewport-h` and `--m-viewport-top` on `style` in step with `viewport`; returns the stop function. */
export function trackVisualViewport(viewport: VisualViewportLike | null | undefined, style: { setProperty(name: string, value: string): void }): () => void {
  if (viewport == null) return () => {};
  const apply = () => {
    style.setProperty("--m-viewport-h", `${Math.round(viewport.height)}px`);
    style.setProperty("--m-viewport-top", `${Math.round(viewport.offsetTop)}px`);
  };
  apply();
  viewport.addEventListener("resize", apply);
  viewport.addEventListener("scroll", apply);
  return () => {
    viewport.removeEventListener("resize", apply);
    viewport.removeEventListener("scroll", apply);
  };
}
