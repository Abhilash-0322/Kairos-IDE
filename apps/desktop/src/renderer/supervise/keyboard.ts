// KAI-356: keyboard navigation for the Supervise multiplexer.
//   - Shift + ArrowLeft while inside a task steps one level out (unzooms a zoomed pane,
//     or returns from a task's agents to the tasks level, matching the Back button).
//   - ArrowLeft / ArrowRight moves focus to the previous / next pane in visual layout order
//     (crossing page boundaries when multiple pages exist, or stepping agents while zoomed).
// Respects M14 focus rules (decision B): plain arrows never steal keys from a focused terminal,
// editor, text input, menu, dialog, tablist, or overlay page; Shift + ArrowLeft never steals
// text selection from real inputs, editors, or overlays, but works from a Supervise terminal pane.
// Pure: no DOM globals, so Node tests cover every case.
import { composing, type KeyInput } from "../commands/keyboard.js";
import { OPEN_MODALS, OPEN_PAGES } from "../queue/focus-scroll.js";
import type { QueueTask } from "../api/tasks.js";
import { layoutTree, leaves, pageKey, reconcile, type PaneLayout } from "./layout.js";
import { superviseAgents, superviseScreen, type SuperviseNav, type SuperviseScreen, type SuperviseSearch, type SuperviseTile } from "./model.js";

/** Elements that own plain ArrowLeft / ArrowRight (terminals, text inputs, editors, arrow widgets, overlays). */
export const PANE_ARROW_OWNERS = [
  ".terminal-wrap", ".cm-editor", "input", "textarea", "select", "[contenteditable]:not([contenteditable='false'])",
  "[role='menu']", "[role='listbox']", "[role='tablist']", "[role='radiogroup']", "[role='slider']", "[role='tree']",
  ".context-menu", "[aria-modal='true']", ".qchat", ".sv-search",
  ".settings-page", ".schedule-page", ".taskmap-page", ".remote-sheet", ".shell-inspector",
].join(", ");

/** Elements that own Shift + ArrowLeft (real text editing, menus, overlays, non-Supervise side panels). */
export const BACK_SHIFT_OWNERS = [
  ".cm-editor", "input", "textarea", "select", "[contenteditable]:not([contenteditable='false'])",
  "[role='menu']", "[role='listbox']", ".context-menu", "[aria-modal='true']", ".qchat", ".sv-search",
  ".settings-page", ".schedule-page", ".taskmap-page", ".remote-sheet", ".shell-inspector",
].join(", ");

export { OPEN_MODALS, OPEN_PAGES };

/** Minimal DOM-element surface read at keydown. */
export type LocatedElement = { closest(selector: string): unknown };

export type SuperviseKeyContext = {
  /** Supervise panel is currently visible (not hidden behind another work mode). */
  visible: boolean;
  /** Inside a task (screen.level === "agents" && screen.task !== null), i.e. the Back button is shown. */
  inTask: boolean;
  /** At least one pane is shown on screen. */
  hasPanes: boolean;
  /** The event's target and document.activeElement; null for body, document, or nothing. */
  target: LocatedElement | null;
  active: LocatedElement | null;
  /** OPEN_MODALS matches something on the page (menus, sheets, command palette). */
  modalOpen: boolean;
  /** OPEN_PAGES matches something on the page (Settings, Schedule, TaskMap, Remote). */
  pageOpen: boolean;
};

export type SuperviseKeyAction =
  | { kind: "back" }
  | { kind: "pane"; direction: -1 | 1 };

/** True when `el` is xterm's helper textarea inside a Supervise terminal pane (not a standalone text input). */
function isSuperviseTerminal(el: LocatedElement): boolean {
  return el.closest(".sv .terminal-wrap") !== null;
}

/** Whether `el` owns Shift + ArrowLeft (real text inputs/editors/overlays, but not a Supervise terminal). */
function ownsShiftBack(el: LocatedElement): boolean {
  if (el.closest(BACK_SHIFT_OWNERS) === null) return false;
  // xterm focuses a hidden <textarea class="xterm-helper-textarea"> inside `.terminal-wrap`.
  // Allow Shift + ArrowLeft from a Supervise terminal pane so stepping out of a task works without
  // clicking outside the terminal first, unless it is also inside a modal/menu/overlay.
  if (isSuperviseTerminal(el) && el.closest(OPEN_MODALS) === null && el.closest(OPEN_PAGES) === null) return false;
  return true;
}

/** Decides what Supervise keyboard action (if any) a keydown triggers. */
export function superviseKeyAction(event: KeyInput, ctx: SuperviseKeyContext): SuperviseKeyAction | null {
  if (!ctx.visible || event.defaultPrevented === true || composing(event)) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (ctx.modalOpen || ctx.pageOpen) return null;

  const focused = [ctx.target, ctx.active].filter((el): el is LocatedElement => el !== null);

  if (event.key === "ArrowLeft" && event.shiftKey) {
    if (!ctx.inTask) return null;
    if (focused.some(ownsShiftBack)) return null;
    return { kind: "back" };
  }

  if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !event.shiftKey) {
    if (!ctx.hasPanes) return null;
    if (focused.some((el) => el.closest(PANE_ARROW_OWNERS) !== null)) return null;
    return { kind: "pane", direction: event.key === "ArrowRight" ? 1 : -1 };
  }

  return null;
}

/** Tiles on a page ordered visually (depth-first through the layout tree, matching left-to-right / top-to-bottom). */
export function visualTileOrder(tiles: readonly SuperviseTile[], layout: PaneLayout): SuperviseTile[] {
  if (tiles.length <= 1) return [...tiles];
  const byKey = new Map(tiles.map((t) => [t.key, t] as const));
  const ordered = leaves(layoutTree(layout)).map((k) => byKey.get(k)).filter((t): t is SuperviseTile => t !== undefined);
  return ordered.length === tiles.length ? ordered : [...tiles];
}

export type PaneStepResult =
  | { kind: "focus"; agentId: string }
  | { kind: "page"; page: number; agentId: string | null }
  | { kind: "zoom"; agentId: string };

/**
 * Computes the next pane to focus when pressing ArrowLeft (-1) or ArrowRight (+1).
 *   - While zoomed inside a task: cycles through that task's agents (staying zoomed).
 *   - In the grid: steps through panes in visual layout order; at a page edge with multiple
 *     pages, flips to the adjacent page (wrapping) and focuses its entry pane; on a single page,
 *     wraps around.
 */
export function stepSupervisePane(input: {
  direction: -1 | 1;
  screen: SuperviseScreen;
  layout: PaneLayout;
  focusAgentId: string | null;
  zoomAgentId: string | null;
  nav: SuperviseNav;
  search: SuperviseSearch;
  tasks: readonly QueueTask[];
  panesPerPage: number;
  stale: boolean;
  getLayout: (key: string) => PaneLayout | null;
}): PaneStepResult | null {
  const { direction, screen } = input;

  if (screen.zoomed && screen.task !== null) {
    const agents = superviseAgents(screen.task);
    if (agents.length <= 1) return null;
    const currentId = input.zoomAgentId ?? screen.tiles[0]?.agent.agent_id ?? null;
    const current = agents.findIndex((a) => a.agent_id === currentId);
    const nextIndex = current < 0 ? (direction > 0 ? 0 : agents.length - 1) : (current + direction + agents.length) % agents.length;
    const next = agents[nextIndex];
    return next === undefined ? null : { kind: "zoom", agentId: next.agent_id };
  }

  if (screen.tiles.length === 0) return null;
  const ordered = visualTileOrder(screen.tiles, input.layout);
  const current = ordered.findIndex((t) => t.agent.agent_id === input.focusAgentId);

  if (current < 0) {
    const entry = direction > 0 ? ordered[0] : ordered[ordered.length - 1];
    return entry === undefined ? null : { kind: "focus", agentId: entry.agent.agent_id };
  }

  const nextIndex = current + direction;
  if (nextIndex >= 0 && nextIndex < ordered.length) {
    const target = ordered[nextIndex];
    return target === undefined ? null : { kind: "focus", agentId: target.agent.agent_id };
  }

  if (screen.tabs.length > 1) {
    const nextPage = (screen.page + direction + screen.tabs.length) % screen.tabs.length;
    const searching = input.search.query.trim() !== "";
    const nextNav: SuperviseNav = searching ? input.nav : { taskId: screen.task?.task_id ?? null, page: nextPage, reveal: null };
    const nextSearch: SuperviseSearch = searching ? { ...input.search, page: nextPage } : input.search;
    const nextScreen = superviseScreen(nextNav, input.tasks, input.panesPerPage, nextSearch, input.stale);
    const nextKey = `${searching ? "search:" : ""}${pageKey(nextScreen.task?.task_id ?? null, nextScreen.page)}`;
    const nextLayout = reconcile(input.getLayout(nextKey), nextScreen.tiles.map((t) => t.key));
    const nextOrdered = visualTileOrder(nextScreen.tiles, nextLayout);
    const entry = direction > 0 ? nextOrdered[0] : nextOrdered[nextOrdered.length - 1];
    return { kind: "page", page: nextPage, agentId: entry?.agent.agent_id ?? null };
  }

  if (ordered.length <= 1) return null;
  const wrapped = ordered[(current + direction + ordered.length) % ordered.length];
  return wrapped === undefined ? null : { kind: "focus", agentId: wrapped.agent.agent_id };
}
