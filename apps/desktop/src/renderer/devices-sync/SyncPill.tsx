// KAI-193 L4: the sync status pill in the window's title bar (M21 section 10), beside the
// walkthrough button. "Synced", "Syncing 3 changes…", "MacBook offline", "Sync paused: update
// needed", or a join request. It reports live health, follows the store's one read and its
// events, and never polls. With sync off, or on a kairosd without sync, it shows nothing.
import { syncPill } from "./model.js";
import { useSyncView } from "./DevicesSyncScreen.js";
import type { SyncStore } from "./store.js";

export function SyncPill(props: { store: SyncStore; onOpen: () => void }) {
  const view = useSyncView(props.store);
  const label = syncPill(view.peers, view.peersRow, view.status);
  if (label === null) return null;
  return (
    <button type="button" className={`chrome sync-pill ${label.tone}`} data-tone={label.tone} onClick={props.onOpen} title="Devices and sync">
      <span className="sync-pill-dot" aria-hidden="true" />
      {label.text}
    </button>
  );
}
