// KSP shapes for remote access (KAI-094 strategy sections 6.1 and 6.3). The
// types come from lane A2's generated registry (@kairos/ksp, commit 4697e57);
// the short local names keep the remote views readable.
import type {
  Device as KspDevice,
  DeviceListResponse,
  DevicePairBeginResponse,
  PairingOfferView,
  ProjectScope as KspProjectScope,
  RemoteAccess,
  RemoteCheck,
  RemoteCheckId,
  RemoteConfigureRequest,
  RemoteFix,
  RemoteStatus as KspRemoteStatus,
} from "@kairos/ksp/ksp";

export type CheckId = RemoteCheckId;
export type Fix = RemoteFix;
export type Check = RemoteCheck;
export type CheckState = RemoteCheck["state"];
export type RemoteStatus = KspRemoteStatus;
export type RemotePhase = RemoteStatus["phase"];
export type Access = RemoteAccess;
export type ProjectScope = KspProjectScope;
export type Device = KspDevice;
export type OfferSummary = PairingOfferView;
export type OfferState = PairingOfferView["state"];
export type DeviceList = DeviceListResponse;
/** `device.pair_begin`'s result. The code is returned once and never stored by kairosd. */
export type PairOffer = Omit<DevicePairBeginResponse, "receipt">;
export type RemoteConfigurePatch = Omit<RemoteConfigureRequest, "command_id">;

/** Section 6.1 check order; kairosd appends the last three from live state. */
export const CHECK_ORDER: readonly CheckId[] = [
  "tailscale_installed", "daemon_running", "logged_in", "node_online", "magicdns", "https_certs",
  "not_tagged", "port_available", "funnel_off", "gateway_listening", "route_published", "route_reachable",
];

/** The section 6.5 request types the desktop relay must pass (policy.rs CONTROL_REQUESTS). */
export const REMOTE_REQUESTS = [
  "remote.status", "remote.configure", "device.pair_begin", "device.pair_cancel", "device.list", "device.update", "device.revoke",
] as const;
