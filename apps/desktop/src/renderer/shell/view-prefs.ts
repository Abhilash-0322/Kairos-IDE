// KAI-124 (the maintainer, 2026-12-03): the View menu's settings. The first is how
// many agent panes the Supervise multiplexer shows per page; later view
// options join this record. Kept per device in localStorage, like the other
// window preferences: a lost or malformed value reads as the defaults.
// KAI-129: Focus Queue's capacity panel joins it, off unless the user turns it on in Settings.
// KAI-231: the Minimal, Custom, and Maximal style, the Supervise pane header, and task notices on cards.
import { useSyncExternalStore } from "react";
import { tilesPerPage } from "../supervise/model.js";

/** KAI-231: where QChat opens: over the queue in the left rail, or in the side panel on the right. */
export type QChatSide = "left" | "right";

/** KAI-231: a preset for the task cards, Supervise panes, and capacity panel (shell/view-style.ts), or Custom. */
export type ViewStyle = "minimal" | "custom" | "maximal";

export type ViewPrefs = {
  panesPerPage: number; capacityPanel: boolean; qchatSide: QChatSide;
  viewStyle: ViewStyle;
  /** Minimal: a Supervise pane's header is its name, agent count, state, and time. */
  supervisePanes: "minimal" | "maximal";
  /** Whether task cards show agents' notices (kairos notify). */
  taskNotices: boolean;
};

export const VIEW_PREFS_KEY = "kairos.view.prefs";

export const DEFAULT_VIEW_PREFS: ViewPrefs = { panesPerPage: tilesPerPage(undefined), capacityPanel: false, qchatSide: "left", viewStyle: "custom", supervisePanes: "maximal", taskNotices: true };

export function parseViewPrefs(raw: string | null): ViewPrefs {
  if (raw === null || raw === "") return DEFAULT_VIEW_PREFS;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== "object" || value === null) return DEFAULT_VIEW_PREFS;
    const record = value as Record<string, unknown>;
    const style = record["viewStyle"];
    return {
      panesPerPage: tilesPerPage(record["panesPerPage"]), capacityPanel: record["capacityPanel"] === true, qchatSide: record["qchatSide"] === "right" ? "right" : "left",
      viewStyle: style === "minimal" || style === "maximal" ? style : "custom",
      supervisePanes: record["supervisePanes"] === "minimal" ? "minimal" : "maximal",
      taskNotices: record["taskNotices"] !== false,
    };
  } catch {
    return DEFAULT_VIEW_PREFS;
  }
}

type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/** A small observable store for useSyncExternalStore. */
export class ViewPrefsStore {
  #current: ViewPrefs;
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  constructor(storage: Storage | null) {
    this.#storage = storage;
    let raw: string | null = null;
    try { raw = storage?.getItem(VIEW_PREFS_KEY) ?? null; } catch { /* Preferences only; defaults apply. */ }
    this.#current = parseViewPrefs(raw);
  }
  get current(): ViewPrefs { return this.#current; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  update(patch: Partial<ViewPrefs>): void {
    const next = parseViewPrefs(JSON.stringify({ ...this.#current, ...patch }));
    if ((Object.keys(next) as (keyof ViewPrefs)[]).every((key) => next[key] === this.#current[key])) return;
    this.#current = next;
    try { this.#storage?.setItem(VIEW_PREFS_KEY, JSON.stringify(next)); } catch { /* Kept for this run only. */ }
    for (const listener of this.#listeners) listener();
  }
}

function browserStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

/** The window's one store. */
export const viewPrefs = new ViewPrefsStore(browserStorage());

const subscribeViewPrefs = (listener: () => void): (() => void) => viewPrefs.subscribe(listener);
const currentViewPrefs = (): ViewPrefs => viewPrefs.current;

/** The window's view preferences, re-rendering on change. */
export function useViewPrefs(): ViewPrefs {
  return useSyncExternalStore(subscribeViewPrefs, currentViewPrefs, currentViewPrefs);
}
