// KAI-231: on the Focus tab, ArrowUp returns the queue rail to its top. The key is only taken when
// nothing else could want it (M14 focus rules): never from a terminal, editor, field, menu, dialog,
// chat, page, or the workbench. Pure, so Node tests cover every case; QueueRail wires it to the page.

/** Anywhere here, ArrowUp belongs to what has focus. */
export const ARROW_UP_OWNERS = [
  ".terminal-wrap", ".cm-editor", "input", "textarea", "select", "[contenteditable]:not([contenteditable='false'])", "[role='menu']", "[role='listbox']",
  ".context-menu", "[aria-modal='true']", ".qchat", ".settings-page", ".schedule-page", ".taskmap-page", ".remote-sheet", ".shell-inspector", ".shell-main",
].join(", ");

/** An open menu or dialog takes the keyboard wherever focus is. */
export const OPEN_MODALS = "[role='menu'], .context-menu, [aria-modal='true']";
/** A page over the workbench takes the keyboard while nothing else has focus. */
export const OPEN_PAGES = ".settings-page, .schedule-page, .taskmap-page, .remote-sheet";

/** What this reads from an element. */
type Located = { closest(selector: string): unknown };

export type FocusScrollKey = {
  readonly key: string;
  readonly metaKey: boolean; readonly ctrlKey: boolean; readonly altKey: boolean; readonly shiftKey: boolean;
  readonly defaultPrevented: boolean;
};

export type FocusScrollContext = {
  /** The rail's shown tab. */
  tab: string;
  /** The rail's scrollTop. */
  scrollTop: number;
  /** The event's target and document.activeElement; null for the body, the document, or nothing. */
  target: Located | null;
  active: Located | null;
  /** OPEN_MODALS matches something on the page. */
  modalOpen: boolean;
  /** OPEN_PAGES matches something on the page. */
  pageOpen: boolean;
};

/** Whether this key press scrolls the Focus queue to its top. */
export function shouldFocusScrollTop(event: FocusScrollKey, context: FocusScrollContext): boolean {
  if (event.key !== "ArrowUp" || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.defaultPrevented) return false;
  if (context.tab !== "focus" || context.scrollTop <= 0 || context.modalOpen) return false;
  const focused = [context.target, context.active].filter((el) => el !== null);
  if (focused.length === 0) return !context.pageOpen;
  return focused.every((el) => el.closest(ARROW_UP_OWNERS) === null && el.closest(".queue-rail") !== null);
}
