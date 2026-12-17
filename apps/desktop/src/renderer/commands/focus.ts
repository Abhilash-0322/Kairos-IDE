// KAI-091 lane 10: reads the keyboard focus context from the DOM at keydown. The frozen
// terminal view (TerminalView.tsx) does not expose its writer lease, so this reads what it
// renders: a `.terminal-wrap` holds the xterm, and any `.notice` inside it means the view
// is not plainly holding input: another client holds or took the lease, keystrokes were
// dropped, the session ended, or the stream has a gap or an error. Only a terminal with no
// notice counts as holding the lease (review fix: an ended or failed view used to count).
// Cmd+W is swallowed either way; this decides only whether it closes the panel.
import type { FocusContext } from "./app-commands.js";

type ElementLike = { closest(selector: string): ElementLike | null; querySelector(selector: string): unknown };

/** Terminal focus and lease for the element that has focus (document.activeElement). */
export function terminalFocus(active: ElementLike | null): { terminalFocused: boolean; terminalHasLease: boolean } {
  const wrap = active?.closest(".terminal-wrap") ?? null;
  if (wrap === null) return { terminalFocused: false, terminalHasLease: false };
  return { terminalFocused: true, terminalHasLease: wrap.querySelector(".notice") == null };
}

/** True when a modal sheet other than the palette is open (Lane 3's sheets set aria-modal). */
export function modalOpen(doc: { querySelector(selector: string): unknown } | undefined): boolean {
  return doc?.querySelector('[aria-modal="true"]:not(.cmd-palette)') != null;
}

export function readFocusContext(base: { activePanelId: string | null; paletteOpen: boolean; hasProject: boolean }, doc: Document | undefined = globalThis.document): FocusContext {
  const active = (doc?.activeElement ?? null) as unknown as ElementLike | null;
  return { ...terminalFocus(active && typeof active.closest === "function" ? active : null), ...base, modalOpen: modalOpen(doc) };
}
