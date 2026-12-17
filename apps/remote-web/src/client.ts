// The phone client without its screens: `@kairos/remote-web/client`
// (package.json "exports"). The native iOS app (KAI-094 lane D,
// apps/desktop/src/renderer/mobile/native/) imports it, so the PWA and the
// app share one implementation of pairing, signing, the gateway calls, the
// WebSocket KSP transport, reconnecting, and the KairosBridge. Nothing here
// renders; the screens stay in src/ui/ and the desktop's mobile/.
export { ACCESS_LABEL, callableTypes } from "./access.js";
export { createRemoteBridge, type RemoteBridge } from "./bridge.js";
export { isRevoked, remoteOpener, type DeviceCredentials, type OpenConnection } from "./connect.js";
export { RemoteControl, type LinkState, type Whoami } from "./control.js";
export { appLinkForPairUrl, appPairLink, APP_SCHEME, gatewayOrigin, macName, parsePairLink, type PairLink } from "./deep-link.js";
export { IndexedDbDeviceStore, MemoryDeviceStore, withGateway, type DeviceStore, type StoredDevice } from "./device-store.js";
export { GatewayClient, GatewayError, type Access, type Fetch, type ProjectScope } from "./gateway.js";
export { defaultLabel, LABEL_MAX, normalizeCode, pairDevice, pairErrorText, type PairResult } from "./pairing.js";
export { bannerText } from "./ui/Banner.js";
export type { SocketFactory } from "./ws-transport.js";
