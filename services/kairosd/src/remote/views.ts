// M12 views (KAI-094 strategy section 6.3): storage rows to the shapes KSP sends. No storage
// import, so the pre-lock KSP registration (remote/register.ts) can use it.
import type { DeviceRow, SettingsRow } from "./store-module.js";

export type Access = "observe" | "respond" | "operate";
export type ProjectScope = "all" | string[];
export type Settings = { enabled: boolean; https_port: number; owner_only: boolean; keep_awake: boolean; ack_ct_notice: boolean };
export type DeviceRecord = {
  device_id: string; label: string; access: Access; project_scope: ProjectScope; public_key_jwk: string; key_thumbprint: string;
  tailscale_login: string | null; tailscale_node: string | null; created_at: string; last_seen_at: string | null; revoked_at: string | null;
};
/** strategy section 6.3 `Device`. */
export type DeviceView = { device_id: string; label: string; access: Access; project_scope: ProjectScope; tailscale_login: string | null; created_at: string; last_seen_at: string | null; revoked_at: string | null; connected: boolean };

export function settingsOf(row: SettingsRow): Settings {
  return { enabled: row.enabled === 1, https_port: row.https_port, owner_only: row.owner_only === 1, keep_awake: row.keep_awake === 1, ack_ct_notice: row.ack_ct_notice === 1 };
}

export function deviceOf(row: DeviceRow): DeviceRecord {
  return {
    device_id: row.device_id, label: row.label, access: row.access as Access, project_scope: JSON.parse(row.project_scope) as ProjectScope,
    public_key_jwk: row.public_key_jwk, key_thumbprint: row.key_thumbprint, tailscale_login: row.tailscale_login, tailscale_node: row.tailscale_node,
    created_at: row.created_at, last_seen_at: row.last_seen_at, revoked_at: row.revoked_at,
  };
}

export function deviceView(device: DeviceRecord, connected: boolean): DeviceView {
  const { device_id, label, access, project_scope, tailscale_login, created_at, last_seen_at, revoked_at } = device;
  return { device_id, label, access, project_scope, tailscale_login, created_at, last_seen_at, revoked_at, connected };
}

