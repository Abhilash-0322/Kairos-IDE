// The sidebar footer pill (KAI-094 strategy section 4.1): "Remote off",
// "Remote on · 2 devices", or "Remote needs attention". It follows the store's
// one read and its `remote.state` pushes; it never polls. A coordinator
// without remote access shows no pill.
import { pillLabel } from "./format.js";
import { useRemoteView } from "./RemotePanel.js";
import type { RemoteStore } from "./store.js";

export function RemotePill(props: { store: RemoteStore; onOpen: () => void }) {
  const label = pillLabel(useRemoteView(props.store));
  if (label === null) return null;
  return (
    <button className={`remote-pill ${label.tone}`} data-tone={label.tone} onClick={props.onOpen} title="Remote access">
      {label.text}
    </button>
  );
}
