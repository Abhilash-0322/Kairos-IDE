// KAI-122 lane C: the task queue rail (the AppShell sidebar) follows the work mode.
// Supervise shows the queue; Review and Prototype give the left edge to the mode's own
// file hierarchy (the Changes list, the workspace file tree), so they start with it closed.
// The user's toggle (toolbar button, rail.toggle, Cmd+B) works in every mode and holds
// until the next mode change, which applies that mode's default again.
import type { WorkMode } from "../workbench/intents.js";

/** The rail's state, tagged with the mode it was decided for. */
export type RailState = { readonly mode: WorkMode; readonly visible: boolean };

/** Only Supervise opens with the queue rail; the other modes put their file hierarchy there. */
export function railShownIn(mode: WorkMode): boolean {
  return mode === "supervise";
}

/** The state a mode starts with: also the state at startup, including a restored layout's mode. */
export function railForMode(mode: WorkMode): RailState {
  return { mode, visible: railShownIn(mode) };
}

/**
 * The state for the mode now on screen. The same mode keeps the user's choice (returning the
 * same object, so callers can tell nothing changed); a different mode resets to its default.
 */
export function railInMode(state: RailState, mode: WorkMode): RailState {
  return state.mode === mode ? state : railForMode(mode);
}

/** The user's toggle, applied in the given mode; it lasts until the mode changes. */
export function railToggled(state: RailState, mode: WorkMode): RailState {
  const current = railInMode(state, mode);
  return { mode, visible: !current.visible };
}

/** Opening the rail outright (lane D's task badge): shown in this mode until the mode changes. */
export function railOpened(state: RailState, mode: WorkMode): RailState {
  const current = railInMode(state, mode);
  return current.visible ? current : { mode, visible: true };
}

/** KAI-122 lane D: the modes that close the rail show the task badge in the toolbar instead. */
export function taskBadgeShownIn(mode: WorkMode): boolean {
  return !railShownIn(mode);
}
