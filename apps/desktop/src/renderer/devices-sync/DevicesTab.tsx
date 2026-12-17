// KAI-193 L4: Settings › Devices. It mounts the Devices and sync screen with the app's sync
// store (shared with the title-bar pill), or its own store when Settings is shown alone.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { SettingsContext } from "../settings/model.js";
import { DevicesSyncScreen } from "./DevicesSyncScreen.js";
import { SyncStore } from "./store.js";

export function DevicesTab(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const own = useMemo(() => (ctx.sync === undefined ? new SyncStore(ctx.bridge) : null), [ctx.sync, ctx.bridge]);
  useEffect(() => (own === null ? undefined : own.start()), [own]);
  const store = ctx.sync ?? own!;
  const list = useSyncExternalStore((notify) => ctx.model.subscribe(notify), () => ctx.model.current, () => ctx.model.current);
  const names = useMemo(() => new Map(list.projects.map((p) => [p.project_id, p.name] as const)), [list.projects]);
  return (
    <DevicesSyncScreen store={store} projectNames={names} intents={ctx.intents}
      onReloadQueue={() => void ctx.model.load()} reloading={list.phase === "loading"}
      {...(ctx.openRemote !== undefined ? { onOpenPhones: ctx.openRemote } : {})} />
  );
}
