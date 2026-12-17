// M14 layout persistence (KAI-091 Lane 4). Dockview's serialized layout is
// wrapped in a Kairos format version plus window identity. Restore validates
// the envelope, every panel's kind and resource, and the grid's references;
// any failure falls back to the mode's default layout. Interim store:
// localStorage (M14 names a SQLite state service; see the Lane 4 morning
// question). Writes are coalesced so a drag storm writes once.
import { isPanelKind, panelId, parseParams, type PanelKind } from "./panels.js";
import type { WorkMode } from "./intents.js";
import { SUPERVISE_KINDS } from "./modes.js";

export const LAYOUT_FORMAT = "kairos.workbench.layout";
// KAI-107: version 2 marks Supervise layouts saved after Supervise became the
// multiplexer. Review and Prototype did not change, so they keep version 1 and
// an older build still restores them (review of KAI-107: a global bump would
// reset every layout in an older build sharing this storage).
export const LAYOUT_VERSION = 2;
/** The version before the multiplexer; Review and Prototype layouts still save it. */
export const LAYOUT_VERSION_PRE_MULTIPLEXER = 1;
export type LayoutVersion = typeof LAYOUT_VERSION | typeof LAYOUT_VERSION_PRE_MULTIPLEXER;

export function layoutVersionFor(mode: WorkMode): LayoutVersion {
  return mode === "supervise" ? LAYOUT_VERSION : LAYOUT_VERSION_PRE_MULTIPLEXER;
}
/**
 * KAI-122 lane E: Review layouts saved since Review became one tabbed group (Changes, Worktree,
 * Evidence) beside a full-height terminal carry this mark; an older Review layout gives way to the
 * template once. A field, not a version bump, so an older build sharing the storage still restores
 * every layout this build saves.
 */
export const REVIEW_TABS_MARK = "review_tabs";
export const LAYOUT_WRITE_DELAY_MS = 500;
export const WORK_MODES: readonly WorkMode[] = ["supervise", "review", "prototype"];
/** Above this the payload is not a layout a person built; refuse it. */
export const LAYOUT_MAX_PANELS = 200;

export type StoredLayout = {
  format: typeof LAYOUT_FORMAT;
  version: LayoutVersion;
  window: string;
  mode: WorkMode;
  saved_at: string;
  /** Dockview's toJSON() payload, kept opaque outside validation. */
  dockview: Record<string, unknown>;
  /** KAI-122 lane E: saved by a build with Review's tabbed template. */
  review_tabs?: true;
};

export type RestoreResult =
  | { ok: true; layout: StoredLayout }
  /** quiet: a planned migration (a pre-multiplexer Supervise layout, a pre-tabs Review layout), shown without a restore note. */
  | { ok: false; reason: string; mode: WorkMode | null; quiet?: true };

export function layoutStorageKey(windowId: string): string {
  return `kairos.workbench.layout:${windowId}`;
}

export function isWorkMode(value: unknown): value is WorkMode {
  return typeof value === "string" && (WORK_MODES as readonly string[]).includes(value);
}

export function serializeLayout(windowId: string, mode: WorkMode, dockview: unknown, now: Date = new Date()): string {
  const layout: StoredLayout = {
    format: LAYOUT_FORMAT, version: layoutVersionFor(mode), window: windowId, mode,
    saved_at: now.toISOString(), dockview: dockview as Record<string, unknown>, [REVIEW_TABS_MARK]: true,
  };
  return JSON.stringify(layout);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Walks Dockview's grid tree; returns the referenced view IDs or an error. */
function gridViews(node: unknown, depth: number, out: string[]): string | null {
  if (depth > 32) return "grid nests too deeply";
  if (!isRecord(node)) return "grid node is not an object";
  if (node["type"] === "leaf") {
    const data = node["data"];
    if (!isRecord(data) || !Array.isArray(data["views"])) return "leaf has no views";
    for (const view of data["views"]) {
      if (typeof view !== "string") return "leaf view is not a string";
      out.push(view);
    }
    return null;
  }
  if (node["type"] === "branch") {
    if (!Array.isArray(node["data"])) return "branch has no children";
    for (const child of node["data"]) {
      const error = gridViews(child, depth + 1, out);
      if (error !== null) return error;
    }
    return null;
  }
  return "grid node has an unknown type";
}

/** Validates a Dockview payload against the panel registry. Null means valid. */
export function validateDockview(dockview: unknown): string | null {
  if (!isRecord(dockview)) return "layout payload is not an object";
  const grid = dockview["grid"];
  if (!isRecord(grid) || !isRecord(grid["root"])) return "layout has no grid";
  const panels = dockview["panels"];
  if (!isRecord(panels)) return "layout has no panels";
  const ids = Object.keys(panels);
  if (ids.length === 0) return "layout has no panels";
  if (ids.length > LAYOUT_MAX_PANELS) return "layout has too many panels";
  for (const id of ids) {
    const panel = panels[id];
    if (!isRecord(panel)) return `panel ${id} is not an object`;
    const kind = panel["contentComponent"];
    if (!isPanelKind(kind)) return `panel ${id} has a stale kind ${String(kind)}`;
    const params = parseParams(kind, panel["params"]);
    if (params === null) return `panel ${id} has an invalid ${kind} resource`;
    if (panel["id"] !== id || panelId(params) !== id) return `panel ${id} does not match its resource`;
  }
  const views: string[] = [];
  const error = gridViews(grid["root"], 0, views);
  if (error !== null) return error;
  if (views.length === 0) return "layout grid shows no panels";
  for (const view of views) if (!Object.hasOwn(panels, view)) return `grid references a missing panel ${view}`;
  // M14 decision A: in-window docking only, and floating groups are off.
  for (const extra of ["floatingGroups", "popoutGroups"]) {
    const list = dockview[extra];
    if (list !== undefined && (!Array.isArray(list) || list.length > 0)) return `layout has ${extra}`;
  }
  return null;
}

/** Parses a stored layout for this window; any failure names a reason. */
export function restoreLayout(raw: string | null, windowId: string): RestoreResult {
  if (raw === null || raw === "") return { ok: false, reason: "no saved layout", mode: null };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "saved layout is not JSON", mode: null };
  }
  if (!isRecord(value)) return { ok: false, reason: "saved layout is not an object", mode: null };
  if (value["format"] !== LAYOUT_FORMAT) return { ok: false, reason: "saved layout has an unknown format", mode: null };
  if (value["window"] !== windowId) return { ok: false, reason: "saved layout belongs to another window", mode: null };
  // From here the payload is this window's: a fallback keeps its saved mode.
  const mode = isWorkMode(value["mode"]) ? value["mode"] : null;
  const version = value["version"];
  if (version !== LAYOUT_VERSION && version !== LAYOUT_VERSION_PRE_MULTIPLEXER) return { ok: false, reason: `saved layout version ${String(version)} is not ${LAYOUT_VERSION}`, mode };
  if (mode === null) return { ok: false, reason: "saved layout has no work mode", mode };
  // KAI-107: a Supervise layout from before the multiplexer gives way to it once.
  if (version === LAYOUT_VERSION_PRE_MULTIPLEXER && mode === "supervise") return { ok: false, reason: "Supervise mode now shows agents side by side", mode, quiet: true };
  // KAI-122 lane E: a Review layout from before the tabbed template gives way to it once.
  if (mode === "review" && value[REVIEW_TABS_MARK] !== true) return { ok: false, reason: "Review now shows Changes, Worktree and Evidence as tabs", mode, quiet: true };
  const error = validateDockview(value["dockview"]);
  if (error !== null) return { ok: false, reason: error, mode };
  // KAI-123: a Supervise layout saved with documents beside the multiplexer gives way to it once.
  // validateDockview checked every panel's kind above.
  const panels = (value["dockview"] as { panels: Record<string, { contentComponent: PanelKind }> }).panels;
  if (mode === "supervise" && Object.values(panels).some((panel) => !SUPERVISE_KINDS.has(panel.contentComponent))) {
    return { ok: false, reason: "Supervise mode now shows agents only", mode, quiet: true };
  }
  return { ok: true, layout: value as StoredLayout };
}

export type Timers = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export const realTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

/**
 * Coalesces layout writes: schedule() during a burst arms one timer, and the
 * write reads the latest state when it fires. flush() writes now if pending.
 */
export class CoalescedWriter {
  private handle: unknown = null;
  private disposed = false;
  private readonly write: () => void;
  private readonly delayMs: number;
  private readonly timers: Timers;
  constructor(write: () => void, delayMs: number = LAYOUT_WRITE_DELAY_MS, timers: Timers = realTimers) {
    this.write = write;
    this.delayMs = delayMs;
    this.timers = timers;
  }
  get pending(): boolean { return this.handle !== null; }
  schedule(): void {
    if (this.disposed || this.handle !== null) return;
    this.handle = this.timers.setTimeout(() => { this.handle = null; this.run(); }, this.delayMs);
  }
  flush(): void {
    if (this.handle === null) return;
    this.timers.clearTimeout(this.handle);
    this.handle = null;
    this.run();
  }
  /** Drops a pending write (used before applying a template that replaces it). */
  cancel(): void {
    if (this.handle !== null) this.timers.clearTimeout(this.handle);
    this.handle = null;
  }
  dispose(): void {
    this.flush();
    this.disposed = true;
  }
  private run(): void {
    if (this.disposed) return;
    try { this.write(); } catch { /* A lost layout write only costs the next restore its manual changes. */ }
  }
}
