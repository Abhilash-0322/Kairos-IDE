// KAI-127: Settings as Focus Queue's full Settings page (QueueSettingsView.swift) in place of the
// old modal sheet. A header with a back chevron, a tab bar of the four Focus Queue tabs (the last
// one chosen reopens), and a scrolling column of cards that starts at the top of each tab. Token
// analytics opens in place of the tabs and returns to them. Lane 1 owns this file.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { KairosBridge } from "../bridge.js";
import { loadCoreSettings, saveCoreSettings, type CoreSettings } from "../api/core-agents.js";
import type { ListModel } from "../load.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import type { SyncStore } from "../devices-sync/store.js";
import type { UpdatesStore } from "../updates/store.js";
import { AnalyticsPage } from "./analytics/AnalyticsPage.js";
import { adjacentSettingsTab, readSettingsTab, saveSettingsTab, SETTINGS_TAB_INFO, SETTINGS_TABS, type SettingsContext, type SettingsTabId } from "./model.js";
import { SettingsTabIcon } from "./shell/tab-icons.js";
import { AgentConfigsTab } from "./sections/AgentConfigsTab.js";
import { AppearanceTab } from "./sections/AppearanceTab.js";
import { GeneralTab } from "./sections/GeneralTab.js";
import { HarnessTab } from "./sections/HarnessTab.js";
import { DevicesTab } from "../devices-sync/DevicesTab.js"; // KAI-193 L4

function browserStorage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function SettingsPage(props: {
  bridge: KairosBridge; model: ListModel; intents: WorkbenchIntents; onClose: () => void;
  /** KAI-193: the app's sync store and Remote access opener, for Settings › Devices. */
  sync?: SyncStore; updates?: UpdatesStore; openRemote?: () => void;
}) {
  const { bridge, model, intents, onClose } = props;
  const storage = useMemo(() => browserStorage(), []);
  const [tab, setTab] = useState<SettingsTabId>(() => readSettingsTab(storage));
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const [settings, setSettings] = useState<CoreSettings | null>(null);
  const [malformed, setMalformed] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const run = { live: true };
    loadCoreSettings(bridge)
      .then((view) => { if (run.live) { setSettings(view.settings); setMalformed(view.malformed); } })
      .catch((error: unknown) => { if (run.live) setMessage(`Settings did not load: ${(error as Error).message}`); });
    // KAI-161: follow live settings.changed events from a paired phone or CLI while Settings is open.
    const off = bridge.ksp.onEvent((msg) => {
      if (!run.live || msg.kind !== "event" || msg.event.type !== "settings.changed") return;
      const body = msg.event.body as { settings?: CoreSettings; malformed?: boolean };
      if (body.settings !== undefined) {
        setSettings(body.settings);
        if (typeof body.malformed === "boolean") setMalformed(body.malformed);
      }
    });
    return () => { run.live = false; off(); };
  }, [bridge]);

  const change = useCallback((changes: Partial<CoreSettings>) => {
    setSettings((current) => (current === null ? current : { ...current, ...changes }));
    setSaving(true);
    saveCoreSettings(bridge, changes)
      .then((view) => { setSettings(view.settings); setMalformed(view.malformed); setMessage("Saved"); })
      .catch((error: unknown) => {
        setMessage(`Not saved: ${(error as Error).message}`);
        loadCoreSettings(bridge).then((view) => setSettings(view.settings)).catch(() => undefined);
      })
      .finally(() => setSaving(false));
  }, [bridge]);

  const choose = (next: SettingsTabId) => { setTab(next); saveSettingsTab(storage, next); };
  const tabRefs = useRef(new Map<SettingsTabId, HTMLButtonElement>());
  const pageRef = useRef<HTMLDivElement>(null);
  // Opening Settings is the user's act, so the page takes focus: Escape and the arrow keys work at once.
  useEffect(() => { pageRef.current?.focus({ preventScroll: true }); }, []);
  // Escape returns to the workbench while focus is on the page (or nowhere), unless a control
  // claimed it first: an open menu, a sheet, or the command palette over the page.
  useEffect(() => {
    if (analyticsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]') !== null) return;
      const target = e.target instanceof Node ? e.target : null;
      if (target !== null && target !== document.body && pageRef.current?.contains(target) !== true) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [analyticsOpen, onClose]);
  const onTabKey = (e: ReactKeyboardEvent) => {
    const next = adjacentSettingsTab(tab, e.key);
    if (next === null) return;
    e.preventDefault();
    choose(next);
    tabRefs.current.get(next)?.focus();
  };

  const ctx: SettingsContext = {
    bridge, model, intents, settings, malformed,
    disabled: settings === null || malformed,
    change,
    openAnalytics: () => setAnalyticsOpen(true),
    close: onClose,
    ...(props.sync !== undefined ? { sync: props.sync } : {}),
    ...(props.updates !== undefined ? { updates: props.updates } : {}),
    ...(props.openRemote !== undefined ? { openRemote: props.openRemote } : {}),
  };

  if (analyticsOpen) return <AnalyticsPage bridge={bridge} onClose={() => setAnalyticsOpen(false)} />;

  return (
    <div className="settings-page" role="region" aria-label="Settings" ref={pageRef} tabIndex={-1}>
      <header className="settings-header">
        <button type="button" className="settings-back" aria-label="Back to Kairos" title="Return to the workbench (Escape)" onClick={onClose}>
          <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3L5 8l5 5" /></svg>
        </button>
        <h1>Settings</h1>
        <span className={`settings-status${message !== null && message !== "Saved" && !saving ? " error" : ""}`} role="status" title={saving ? undefined : message ?? undefined}>{saving ? "Saving…" : message ?? ""}</span>
        <span className="settings-app">Kairos</span>
      </header>
      <nav className="settings-tabs" role="tablist" aria-label="Settings tabs" onKeyDown={onTabKey}>
        {SETTINGS_TABS.map((id) => (
          <button key={id} type="button" role="tab" id={`settings-tab-${id}`} aria-selected={id === tab} aria-controls="settings-tabpanel" tabIndex={id === tab ? 0 : -1}
            ref={(el) => { if (el === null) tabRefs.current.delete(id); else tabRefs.current.set(id, el); }}
            className={id === tab ? "on" : ""} title={SETTINGS_TAB_INFO[id].help} onClick={() => choose(id)}>
            <SettingsTabIcon tab={id} />
            <span>{SETTINGS_TAB_INFO[id].title}</span>
          </button>
        ))}
      </nav>
      {malformed ? <div className="fq-card-message" role="alert">settings.json in Kairos&apos;s support folder does not parse. Extraction is off until you fix or remove it.</div> : null}
      {/* Keyed by tab, so each tab starts at its top instead of the previous tab's offset. */}
      <div className="settings-scroll" key={tab} id="settings-tabpanel" role="tabpanel" aria-labelledby={`settings-tab-${tab}`}>
        <div className={tab === "devices" ? "settings-column wide" : "settings-column"}>
          {tab === "agents" ? <AgentConfigsTab ctx={ctx} />
            : tab === "appearance" ? <AppearanceTab ctx={ctx} />
            : tab === "general" ? <GeneralTab ctx={ctx} />
            : tab === "devices" ? <DevicesTab ctx={ctx} />
            : <HarnessTab ctx={ctx} />}
        </div>
      </div>
    </div>
  );
}
