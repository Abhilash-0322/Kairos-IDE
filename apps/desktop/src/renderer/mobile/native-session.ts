// The native iOS app's connection to a Mac (KAI-094 lane D). The app is the
// KAI-097 mobile shell; this decides which bridge it runs on:
//
// - Paired: the gateway bridge from @kairos/remote-web/client, the same
//   pairing, signing, WebSocket KSP transport, and reconnect code the PWA
//   uses, pointed at the gateway origin the device paired with.
// - Unpaired: the demo bridge, labelled Demo (MobileShell).
// - A `kairos://pair?gateway=…#c=…` link (cold start or while running) opens
//   the pair screen over either.
//
// The app's page origin is `tauri://localhost`, not the gateway's, so the
// gateway origin is stored with the device (withGateway) and every signature
// binds it (GatewayClient.origin). The pairing code lives only in memory
// while the pair screen shows; the link is never stored or logged.
import {
  createRemoteBridge,
  GatewayClient,
  gatewayOrigin,
  macName,
  pairDevice,
  parsePairLink,
  remoteOpener,
  RemoteControl,
  withGateway,
  type DeviceStore,
  type Fetch,
  type PairLink,
  type RemoteBridge,
  type SocketFactory,
  type StoredDevice,
} from "@kairos/remote-web/client";
import { runConnectionCheck, type CheckStep } from "./connection-check.js";

/** The deep-link plugin's two halves (@tauri-apps/plugin-deep-link getCurrent and onOpenUrl). */
export interface DeepLinkSource {
  /** The links that launched the app (cold start), or null. */
  current(): Promise<string[] | null>;
  /** Links that arrive while the app runs (warm start). Resolves to an unlisten function. */
  listen(handler: (urls: string[]) => void): Promise<() => void>;
}

export type NativeDeps = {
  store: DeviceStore;
  fetch: Fetch;
  socket: SocketFactory;
  deepLinks: DeepLinkSource | null;
  /** hello's `client` for connections from this app. */
  client: { name: string; version: string };
  /** Content-policy violations (the webview's securitypolicyviolation event), so the connection check can name the app as the cause. */
  policyViolations?: (listener: (blockedUri: string) => void) => () => void;
};

/** One paired Mac: its control connection and the bridge the shell renders over. */
export type LiveSession = {
  device: StoredDevice;
  gateway: string;
  mac: string;
  control: RemoteControl;
  bridge: RemoteBridge;
  /** True once the first connection came up; the shell stays mounted through later drops. */
  wasOnline: () => boolean;
};

export type PairRequest = PairLink & { mac: string };

export type NativeView =
  | { view: "loading" }
  | { view: "pair"; request: PairRequest; pairedWith: string | null }
  | { view: "revoked" }
  | { view: "live"; session: LiveSession }
  | { view: "demo"; notice: string | null };

/** The first link in a batch that is a pair link; others are ignored. */
export function firstPairLink(urls: readonly string[] | null): PairRequest | null {
  for (const url of urls ?? []) {
    const link = parsePairLink(url);
    if (link !== null) return { ...link, mac: macName(link.gateway) };
  }
  return null;
}

export class NativeSession {
  private readonly deps: NativeDeps;
  private ready = false;
  private live: LiveSession | null = null;
  private request: PairRequest | null = null;
  private revoked = false;
  private notice: string | null = null;
  private unlisten: (() => void) | null = null;
  private disposed = false;
  private snapshot: NativeView = { view: "loading" };
  private readonly listeners = new Set<() => void>();

  constructor(deps: NativeDeps) {
    this.deps = deps;
  }

  get current(): NativeView { return this.snapshot; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    const next: NativeView = !this.ready ? { view: "loading" }
      : this.request !== null ? { view: "pair", request: this.request, pairedWith: this.live?.mac ?? null }
      : this.revoked ? { view: "revoked" }
      : this.live !== null ? { view: "live", session: this.live }
      : { view: "demo", notice: this.notice };
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  /**
   * Loads the stored device and the launch link, then listens for links. The
   * listener goes first, so a link that arrives during startup is not lost.
   */
  async start(): Promise<void> {
    const links = this.deps.deepLinks;
    if (links !== null) {
      try {
        const off = await links.listen((urls) => this.openLinks(urls));
        if (this.disposed) off(); else this.unlisten = off;
      } catch {
        // Without the plugin the app still runs; only the QR shortcut is lost.
      }
    }
    let device: StoredDevice | null = null;
    try {
      device = await this.deps.store.load();
    } catch (error) {
      this.notice = `This phone cannot keep a pairing key here (${(error as Error).message}).`;
    }
    if (this.disposed) return;
    // A record without a usable gateway (say, written by an older build) counts as unpaired.
    const stored = device?.gateway === undefined ? null : gatewayOrigin(device.gateway);
    if (device !== null && stored !== null) this.live = this.connect(device, stored);
    let launch: string[] | null = null;
    if (links !== null) {
      try { launch = await links.current(); } catch { launch = null; }
    }
    if (this.disposed) return;
    this.request ??= firstPairLink(launch);
    this.ready = true;
    this.changed();
  }

  /** A warm-start link. A link that is not a pair link changes nothing. */
  openLinks(urls: readonly string[]): void {
    const request = firstPairLink(urls);
    if (request === null || this.disposed) return;
    this.request = request;
    if (this.ready) this.changed();
  }

  /** Pairs with the open request's Mac; on success that Mac replaces any earlier one. */
  async pair(code: string, label: string): Promise<void> {
    const request = this.request;
    if (request === null) throw new Error("no pairing request is open");
    const gateway = new GatewayClient(request.gateway, this.deps.fetch);
    const result = await pairDevice(gateway, withGateway(this.deps.store, request.gateway), code, label);
    if (this.disposed) return;
    this.live?.control.stop();
    this.live = this.connect({ ...result.device, gateway: request.gateway }, request.gateway);
    this.request = null;
    this.revoked = false;
    this.notice = null;
    this.changed();
  }

  cancelPair(): void {
    this.request = null;
    this.changed();
  }

  /** The revoked screen's OK: back to demo data until the next pairing. */
  acknowledgeRevoked(): void {
    this.revoked = false;
    this.changed();
  }

  /** Forget this phone's key; the Mac keeps the device listed until it is revoked there. */
  async forget(): Promise<void> {
    this.live?.control.stop();
    this.live = null;
    await this.deps.store.clear();
    this.changed();
  }

  /**
   * Settings > Check connection (KAI-111). The paired Mac's gateway runs
   * every step with this phone's key; any other gateway runs only the
   * network step, so an unpaired phone can still prove the Tailscale path.
   */
  checkConnection(gateway: string, onUpdate: (steps: CheckStep[]) => void = () => {}): Promise<CheckStep[]> {
    const live = this.live !== null && this.live.gateway === gateway ? this.live : null;
    const violations = this.deps.policyViolations;
    const run = runConnectionCheck({
      gateway,
      fetch: this.deps.fetch,
      socket: this.deps.socket,
      client: this.deps.client,
      device: live === null ? null : { device_id: live.device.device_id, privateKey: live.device.key.privateKey },
      ...(violations === undefined ? {} : { onPolicyViolation: violations }),
    }, onUpdate);
    // The check read this phone's grant on its own socket; make the app's link agree with it.
    return live === null ? run : run.finally(() => void live.control.probe());
  }

  dispose(): void {
    this.disposed = true;
    this.unlisten?.();
    this.unlisten = null;
    this.live?.control.stop();
    this.listeners.clear();
  }

  private connect(device: StoredDevice, origin: string): LiveSession {
    const gateway = new GatewayClient(origin, this.deps.fetch);
    const open = remoteOpener({
      gateway,
      socket: this.deps.socket,
      client: this.deps.client,
      device: async () => ({ device_id: device.device_id, privateKey: device.key.privateKey }),
    });
    let session: LiveSession;
    const control = new RemoteControl(open, {
      // Strategy 4.3 item 5: a revoked phone deletes its key and holds nothing.
      onRevoked: () => {
        void this.deps.store.clear().catch(() => {}).finally(() => {
          if (this.live !== session) return;
          this.live = null;
          this.revoked = true;
          this.changed();
        });
      },
    });
    let online = false;
    control.onState((state) => { if (state.state === "online") online = true; });
    session = { device, gateway: gateway.origin, mac: macName(gateway.origin), control, bridge: createRemoteBridge(control, open), wasOnline: () => online };
    control.start();
    return session;
  }
}
