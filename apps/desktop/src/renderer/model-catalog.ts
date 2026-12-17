// KAI-242 (the maintainer, 2026-12-16): the provider CLIs' own model lists, read from kairosd's `models.list`, so a
// CLI update's new models reach every model menu with no Kairos change. The built-in lists
// (launch-options.ts) show until the first answer, and stay for a provider kairosd has no list for (Gemini
// CLI), an older kairosd, or a device that cannot ask. The last answer is kept on this device, so a new
// window starts from it. It never polls (M16-C4): it reads when the app opens, when the window comes back,
// and when a launch form opens.
import { useEffect, useSyncExternalStore } from "react";

export type ModelChoice = { label: string; model: string; efforts?: readonly string[] };
export type LiveModels = Readonly<Record<string, readonly ModelChoice[]>>;

const STORAGE_KEY = "kairos.models.catalog";
/** kairosd answers from memory unless a CLI changed, so this only merges a burst of focus events. */
export const CATALOG_MIN_GAP_MS = 5_000;

const filled = (value: unknown): value is string => typeof value === "string" && value !== "";

/** A `models.list` body as choices per provider; malformed rows, and providers left with none, are dropped. */
export function parseModelCatalog(body: unknown): LiveModels {
  const out: Record<string, readonly ModelChoice[]> = {};
  const providers = (body as { providers?: unknown } | null)?.providers;
  for (const row of Array.isArray(providers) ? providers as { provider?: unknown; models?: unknown }[] : []) {
    if (!filled(row?.provider) || !Array.isArray(row.models)) continue;
    const models = (row.models as { model?: unknown; label?: unknown; efforts?: unknown }[])
      .filter((m) => filled(m?.model) && filled(m.label))
      .map((m) => ({ model: m.model as string, label: m.label as string, efforts: Array.isArray(m.efforts) ? m.efforts.filter(filled) : [] }));
    if (models.length > 0) out[row.provider] = models;
  }
  return out;
}

function saved(): LiveModels {
  try {
    const models = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "null") as Record<string, unknown> | null;
    return parseModelCatalog({ providers: Object.entries(models ?? {}).map(([provider, list]) => ({ provider, models: list })) });
  } catch { return {}; }
}

let live: LiveModels | null = null;
const listeners = new Set<() => void>();

/** The CLIs' lists as last answered: this window's, else the one this device kept. */
export function liveModels(): LiveModels {
  live ??= saved();
  return live;
}

/** Takes an answer's lists. A provider it lacks (no longer installed) goes back to its built-in list. */
export function setLiveModels(next: LiveModels | null): void {
  if (next !== null && JSON.stringify(next) === JSON.stringify(liveModels())) return;
  live = next;
  if (next !== null) try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* per-device convenience only */ }
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

type CallingBridge = { ksp: { call(type: string, body: Record<string, unknown>): Promise<unknown> } };
const reads = new WeakMap<CallingBridge, { at: number; running: boolean }>();

/** Asks kairosd for the lists, at most once per gap. A failure keeps the lists in hand. */
export async function refreshModelCatalog(bridge: CallingBridge, now: number = Date.now()): Promise<void> {
  const read = reads.get(bridge) ?? { at: -Infinity, running: false };
  if (read.running || now - read.at < CATALOG_MIN_GAP_MS) return;
  reads.set(bridge, { at: now, running: true });
  try {
    const body = await bridge.ksp.call("models.list", {});
    const next = { ...parseModelCatalog(body) } as Record<string, readonly ModelChoice[]>;
    // An installed CLI that has not answered yet keeps the list this device had.
    const unread = (body as { unread?: unknown } | null)?.unread;
    for (const provider of Array.isArray(unread) ? unread.filter(filled) : []) {
      const kept = liveModels()[provider];
      if (next[provider] === undefined && kept !== undefined) next[provider] = kept;
    }
    if (Object.keys(next).length > 0) setLiveModels(next);
  } catch { /* an older kairosd, a device without access, or kairosd restarting */ }
  finally { reads.set(bridge, { at: now, running: false }); }
}

/** Re-renders when the lists change. */
export function useLiveModels(): LiveModels {
  return useSyncExternalStore(subscribe, liveModels, liveModels);
}

/** A launch form's lists: read again as it opens, and followed while it is open. */
export function useFreshModels(bridge: CallingBridge): void {
  useLiveModels();
  useEffect(() => { void refreshModelCatalog(bridge); }, [bridge]);
}

/** The window's lists: read once kairosd is ready and whenever the window comes back into view. */
export function useModelCatalog(bridge: CallingBridge, ready: boolean): void {
  useLiveModels();
  useEffect(() => {
    if (!ready) return;
    void refreshModelCatalog(bridge);
    const back = (): void => { if (document.visibilityState === "visible") void refreshModelCatalog(bridge); };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => { document.removeEventListener("visibilitychange", back); window.removeEventListener("focus", back); };
  }, [bridge, ready]);
}
