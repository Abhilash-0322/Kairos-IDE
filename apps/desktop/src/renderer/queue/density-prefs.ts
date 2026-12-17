// KAI-133: Settings › Appearance › Task cards. Two per-device defaults, in the
// appearance-prefs.ts pattern (localStorage, never throwing, malformed reads as
// the default), each Maximal or Minimal:
//   layout  maximal: the card as it has always been (the default)
//           minimal: the KAI-133 canvas-approved condensed card: smaller type,
//           the summary behind a ▸ Summary disclosure, View Context in the badge
//           row, one-line agent rows with one merged status pill, and Task
//           details only in the ⋯ menu
//   view    maximal: cards open expanded (the default)
//           minimal: cards open compressed to their title row
// A card's ⋯ menu overrides either one for that card alone. A layout override is
// kept per device; a compress override is view state for this run. Changing a
// default in Settings applies it to every card again (the overrides are cleared).
// The chevron under a card's checkbox compresses or expands every card at once.

export type CardMode = "maximal" | "minimal";
export type DensityPrefs = { layout: CardMode; view: CardMode };
/** The prefs, the per-card overrides and the compress view state; stable between changes, for useSyncExternalStore. */
export type DensitySnapshot = DensityPrefs & {
  /** Per-card layout overrides, by task id (persisted). */
  layoutOverrides: Readonly<Record<string, CardMode>>;
  /** Whether cards without an override are compressed: starts at view === "minimal", the chevron flips it. */
  compressed: boolean;
  /** Per-card compress overrides from the ⋯ menu, by task id (never persisted). */
  compressOverrides: Readonly<Record<string, boolean>>;
};

export const LAYOUT_KEY = "kairos.queue.layout";
export const VIEW_KEY = "kairos.queue.view";
export const LAYOUT_OVERRIDES_KEY = "kairos.queue.layout-overrides";

export const DEFAULT_DENSITY_PREFS: DensityPrefs = { layout: "maximal", view: "maximal" };

export const parseMode = (raw: string | null | undefined): CardMode => (raw === "minimal" ? "minimal" : "maximal");

/** A JSON object of task id → "maximal" | "minimal"; anything else is dropped. */
export function parseLayoutOverrides(raw: string | null | undefined): Record<string, CardMode> {
  if (typeof raw !== "string" || raw === "") return {};
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return {}; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, CardMode> = {};
  for (const [id, mode] of Object.entries(value as Record<string, unknown>)) {
    if (id !== "" && (mode === "maximal" || mode === "minimal")) out[id] = mode;
  }
  return out;
}

type ReadStorage = { getItem(key: string): string | null };
type Storage = ReadStorage & { setItem(key: string, value: string): void; removeItem(key: string): void };

const readKey = (storage: ReadStorage | null, key: string): string | null => {
  try { return storage?.getItem(key) ?? null; } catch { return null; }
};

export function readDensityPrefs(storage: ReadStorage | null): DensityPrefs {
  return { layout: parseMode(readKey(storage, LAYOUT_KEY)), view: parseMode(readKey(storage, VIEW_KEY)) };
}

/** Writes each choice; a default (or an empty override map) removes its key, so storage holds only real choices. */
function save(storage: Storage | null, snapshot: DensitySnapshot): void {
  const write = (key: string, value: string | null) => {
    try {
      if (value === null) storage?.removeItem(key);
      else storage?.setItem(key, value);
    } catch { /* Applied for this run only. */ }
  };
  write(LAYOUT_KEY, snapshot.layout === "maximal" ? null : snapshot.layout);
  write(VIEW_KEY, snapshot.view === "maximal" ? null : snapshot.view);
  write(LAYOUT_OVERRIDES_KEY, Object.keys(snapshot.layoutOverrides).length === 0 ? null : JSON.stringify(snapshot.layoutOverrides));
}

const sameMap = <T>(a: Readonly<Record<string, T>>, b: Readonly<Record<string, T>>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
};
const same = (a: DensitySnapshot, b: DensitySnapshot) =>
  a.layout === b.layout && a.view === b.view && a.compressed === b.compressed
  && sameMap(a.layoutOverrides, b.layoutOverrides) && sameMap(a.compressOverrides, b.compressOverrides);

/** The layout one card shows: its ⋯ override, else the default. */
export const cardLayout = (s: DensitySnapshot, taskId: string): CardMode => s.layoutOverrides[taskId] ?? s.layout;
/** Whether one card is compressed: its ⋯ override, else the shared state. */
export const cardCompressed = (s: DensitySnapshot, taskId: string): boolean => s.compressOverrides[taskId] ?? s.compressed;

/** One observable store per window, for useSyncExternalStore. */
export class DensityStore {
  #snapshot: DensitySnapshot;
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  constructor(storage: Storage | null) {
    this.#storage = storage;
    const prefs = readDensityPrefs(storage);
    this.#snapshot = {
      ...prefs,
      layoutOverrides: parseLayoutOverrides(readKey(storage, LAYOUT_OVERRIDES_KEY)),
      compressed: prefs.view === "minimal",
      compressOverrides: {},
    };
  }
  get current(): DensitySnapshot { return this.#snapshot; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  /** Settings: a new default applies to every card, so it clears that setting's overrides. */
  update(patch: Partial<DensityPrefs>): void {
    const s = this.#snapshot;
    const layout = patch.layout === undefined ? s.layout : parseMode(patch.layout);
    const view = patch.view === undefined ? s.view : parseMode(patch.view);
    const layoutChanged = layout !== s.layout;
    const viewChanged = view !== s.view;
    if (!layoutChanged && !viewChanged) return;
    this.#commit({
      layout, view,
      layoutOverrides: layoutChanged ? {} : s.layoutOverrides,
      compressed: viewChanged ? view === "minimal" : s.compressed,
      compressOverrides: viewChanged ? {} : s.compressOverrides,
    }, true);
  }
  /** ⋯ menu: one card's layout. Choosing the default drops the override. */
  setTaskLayout(taskId: string, layout: CardMode): void {
    const overrides = { ...this.#snapshot.layoutOverrides };
    if (layout === this.#snapshot.layout) delete overrides[taskId];
    else overrides[taskId] = layout;
    this.#commit({ ...this.#snapshot, layoutOverrides: overrides }, true);
  }
  /** ⋯ menu (and editing a compressed card): one card compresses or expands; the others keep theirs. */
  setTaskCompressed(taskId: string, compressed: boolean): void {
    const overrides = { ...this.#snapshot.compressOverrides };
    if (compressed === this.#snapshot.compressed) delete overrides[taskId];
    else overrides[taskId] = compressed;
    this.#commit({ ...this.#snapshot, compressOverrides: overrides }, false);
  }
  /** The chevron: every card compresses or expands together. */
  setCompressedAll(compressed: boolean): void {
    this.#commit({ ...this.#snapshot, compressed, compressOverrides: {} }, false);
  }
  /** Re-reads storage: another window changed a choice. Notifies on a change. */
  refresh(): void {
    const s = this.#snapshot;
    const prefs = readDensityPrefs(this.#storage);
    const viewChanged = prefs.view !== s.view;
    this.#commit({
      ...prefs,
      layoutOverrides: parseLayoutOverrides(readKey(this.#storage, LAYOUT_OVERRIDES_KEY)),
      compressed: viewChanged ? prefs.view === "minimal" : s.compressed,
      compressOverrides: viewChanged ? {} : s.compressOverrides,
    }, false);
  }
  #commit(next: DensitySnapshot, persist: boolean): void {
    if (same(next, this.#snapshot)) return;
    this.#snapshot = next;
    if (persist) save(this.#storage, next);
    for (const listener of this.#listeners) listener();
  }
}

function browserStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

/** The window's one store. */
export const densityPrefs = new DensityStore(browserStorage());
