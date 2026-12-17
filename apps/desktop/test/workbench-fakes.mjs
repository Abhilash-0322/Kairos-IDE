// Test doubles for the KAI-091 Lane 4 workbench: a WorkbenchSurface that
// behaves like Dockview's (layout events arrive in a microtask), manual
// timers, and an in-memory key-value store.

export class FakeTimers {
  constructor() { this.now = 0; this.queue = []; this.seq = 0; }
  setTimeout = (fn, ms) => {
    const handle = { id: ++this.seq, at: this.now + ms, fn };
    this.queue.push(handle);
    return handle;
  };
  clearTimeout = (handle) => {
    this.queue = this.queue.filter((h) => h !== handle);
  };
  get pending() { return this.queue.length; }
  /** Advances the clock, firing due timers in order. */
  advance(ms) {
    const end = this.now + ms;
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at);
      const next = this.queue[0];
      if (next === undefined || next.at > end) break;
      this.queue.shift();
      this.now = next.at;
      next.fn();
    }
    this.now = end;
  }
}

export class MemoryStore {
  constructor(entries = {}) { this.map = new Map(Object.entries(entries)); this.writes = 0; }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.writes += 1; this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
}

export const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A Dockview-shaped payload for a list of panel specs, all in one group. */
export function dockviewPayload(panels) {
  return {
    grid: { root: { type: "branch", data: [{ type: "leaf", data: { views: panels.map((p) => p.id), id: "1", activeView: panels[0]?.id } }] }, width: 800, height: 600, orientation: "HORIZONTAL" },
    panels: Object.fromEntries(panels.map((p) => [p.id, { id: p.id, contentComponent: p.params.kind, params: p.params, title: p.title }])),
    activeGroup: "1",
  };
}

export class FakeSurface {
  /** `groups: true` reports Dockview-like groups: "within" joins the reference's group, any other position makes a new one. */
  constructor(options = {}) {
    this.groups = options.groups === true;
    this.groupSeq = 0;
    this.list = [];
    this.active = null;
    this.ops = [];
    this.layoutListeners = new Set();
    this.activeListeners = new Set();
    this.refuseFromJSON = false;
  }
  panels() { return this.list.map((p) => ({ id: p.id, kind: p.params.kind, params: p.params, ...(this.groups ? { group: p.group } : {}) })); }
  /** The panel IDs in each group, in group order (groups mode). */
  groupsOf() {
    const out = new Map();
    for (const p of this.list) out.set(p.group, [...(out.get(p.group) ?? []), p.id]);
    return [...out.values()];
  }
  ids() { return this.list.map((p) => p.id); }
  activePanelId() { return this.active; }
  addPanel(spec, position) {
    if (this.list.some((p) => p.id === spec.id)) throw new Error(`duplicate panel ${spec.id}`);
    this.ops.push(["add", spec.id, position ?? null]);
    const reference = position?.direction === "within" ? this.list.find((p) => p.id === position.referenceId) : undefined;
    const group = reference?.group ?? `g${++this.groupSeq}`;
    const entry = { id: spec.id, params: spec.params, title: spec.title, position: position ?? null, group };
    // inPlace: the new tab goes just before its reference, as Dockview's `index` places it.
    const at = reference !== undefined && position.inPlace === true ? this.list.indexOf(reference) : -1;
    if (at >= 0) this.list.splice(at, 0, entry);
    else this.list.push(entry);
    this.setActive(spec.id);
    this.changed(true);
  }
  focusPanel(id) { this.ops.push(["focus", id]); if (this.list.some((p) => p.id === id)) this.setActive(id); }
  closePanel(id) {
    this.ops.push(["close", id]);
    this.list = this.list.filter((p) => p.id !== id);
    if (this.active === id) this.setActive(this.list.at(-1)?.id ?? null);
    this.changed(true);
  }
  setTitle(id, title) { this.ops.push(["title", id, title]); const p = this.list.find((x) => x.id === id); if (p) p.title = title; }
  clear() { this.ops.push(["clear"]); this.list = []; this.setActive(null); this.changed(true); }
  toJSON() { return dockviewPayload(this.list); }
  fromJSON(data) {
    this.ops.push(["fromJSON"]);
    if (this.refuseFromJSON) throw new Error("dockview refused the payload");
    // A payload panel may name its group (groups mode); dockviewPayload puts every panel in group "1".
    this.list = Object.values(data.panels).map((p) => ({ id: p.id, params: p.params, title: p.title, position: null, group: p.group ?? "1" }));
    this.setActive(this.list[0]?.id ?? null);
    this.changed(true);
  }
  onLayoutChange(listener) { this.layoutListeners.add(listener); return () => this.layoutListeners.delete(listener); }
  onActivePanelChange(listener) { this.activeListeners.add(listener); return () => this.activeListeners.delete(listener); }
  /** A user drag: a structural change the controller did not make. */
  userMove() { this.changed(true); }
  userResize() { this.changed(false); }
  setActive(id) {
    if (this.active === id) return;
    this.active = id;
    for (const l of this.activeListeners) l(id);
  }
  // Dockview batches layout events into a microtask (AsapEvent).
  changed(structural) {
    queueMicrotask(() => { for (const l of this.layoutListeners) l(structural); });
  }
}
