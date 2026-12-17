// Entry. The pairing code is taken out of the URL before anything renders
// (strategy 4.3 item 1), then the app starts on the real gateway: same-origin
// fetch for the HTTP routes and the browser WebSocket for /ksp.
import "@xterm/xterm/css/xterm.css";
import "./app.css";
import { createRoot } from "react-dom/client";
import { remoteOpener } from "./connect.js";
import { IndexedDbDeviceStore } from "./device-store.js";
import { GatewayClient } from "./gateway.js";
import { defaultLabel, takePairFragment } from "./pairing.js";
import { App, type AppDeps } from "./ui/App.js";

const initialCode = takePairFragment(window.location, window.history);
if (window.location.pathname.endsWith("/pair")) window.history.replaceState(null, "", window.location.pathname.replace(/pair$/, ""));

const HINT_KEY = "kairos-remote.install-hint-dismissed"; // A UI preference, not a credential.
const store = new IndexedDbDeviceStore();
const gateway = new GatewayClient(window.location.origin, (url, init) => fetch(url, init));
const open = remoteOpener({
  gateway,
  socket: (url, protocols) => new WebSocket(url, protocols),
  device: async () => {
    const device = await store.load();
    return device === null ? null : { device_id: device.device_id, privateKey: device.key.privateKey };
  },
});

const deps: AppDeps = {
  store,
  gateway,
  open,
  initialCode,
  defaultLabel: defaultLabel(navigator.userAgent),
  userAgent: navigator.userAgent,
  standalone: window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true,
  installHintDismissed: (() => { try { return localStorage.getItem(HINT_KEY) === "1"; } catch { return false; } })(),
  dismissInstallHint: () => { try { localStorage.setItem(HINT_KEY, "1"); } catch { /* Private mode. */ } },
  onWake: (wake) => {
    const visible = () => { if (document.visibilityState === "visible") wake(); };
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", visible);
    return () => { window.removeEventListener("online", wake); document.removeEventListener("visibilitychange", visible); };
  },
};

// The service worker caches only the app shell (public/sw.js); it is
// optional, so a browser that refuses it still runs the app.
if ("serviceWorker" in navigator && window.isSecureContext) {
  void navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
}

createRoot(document.getElementById("root")!).render(<App deps={deps} />);
