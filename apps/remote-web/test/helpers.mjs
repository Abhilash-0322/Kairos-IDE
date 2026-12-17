// Shared test wiring: a mock gateway on loopback and the PWA's own modules
// talking to it through Node's fetch and WebSocket. Node's clients send no
// Origin header (a browser always does on POST and upgrade), so the test
// transport adds the page origin, as the phone's browser would.
import { startMockGateway } from "../dev/mock-gateway.mjs";
import { remoteOpener } from "../dist-node/connect.js";
import { RemoteControl } from "../dist-node/control.js";
import { MemoryDeviceStore } from "../dist-node/device-store.js";
import { GatewayClient } from "../dist-node/gateway.js";
import { pairDevice } from "../dist-node/pairing.js";

export async function gatewayFixture(t, options = {}) {
  const gateway = await startMockGateway(options);
  t.after(() => gateway.close());
  const fetchImpl = (url, init) => fetch(url, { ...init, headers: { ...init.headers, origin: gateway.origin } });
  const socket = (url, protocols) => new WebSocket(url, { protocols, headers: { origin: gateway.origin } });
  const client = new GatewayClient(gateway.origin, fetchImpl);
  const store = new MemoryDeviceStore();
  const open = remoteOpener({
    gateway: client,
    socket,
    device: async () => { const d = await store.load(); return d === null ? null : { device_id: d.device_id, privateKey: d.key.privateKey }; },
    timeoutMs: 5_000,
  });
  return { gateway, client, store, open, socket, fetchImpl };
}

export async function pairedFixture(t, access = "respond", options = {}) {
  const fx = await gatewayFixture(t, options);
  const code = fx.gateway.makeOffer(access);
  const paired = await pairDevice(fx.client, fx.store, code, "Test phone");
  return { ...fx, paired, deviceId: paired.device.device_id };
}

/** Fake timers: setTimeout records the delay; `fire()` runs the next one. */
export function fakeTimers() {
  let now = 0;
  const queue = [];
  return {
    delays: [],
    setTimeout(fn, ms) { const handle = { fn, at: now + ms }; queue.push(handle); this.delays.push(ms); return handle; },
    clearTimeout(handle) { const i = queue.indexOf(handle); if (i >= 0) queue.splice(i, 1); },
    now: () => now,
    pending: () => queue.length,
    fire() { queue.sort((a, b) => a.at - b.at); const next = queue.shift(); if (!next) return false; now = next.at; next.fn(); return true; },
  };
}

export function waitFor(predicate, { timeoutMs = 5_000, label = "condition" } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try { value = predicate(); } catch (error) { reject(error); return; }
      if (value) { resolve(value); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error(`timed out waiting for ${label}`)); return; }
      setTimeout(tick, 10);
    };
    tick();
  });
}

export function control(fx, timers) {
  let revoked = 0;
  const c = new RemoteControl(fx.open, { ...(timers ? { timers } : {}), onRevoked: () => { revoked += 1; void fx.store.clear(); } });
  return { c, revokedCount: () => revoked };
}
