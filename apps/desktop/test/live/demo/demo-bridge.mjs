// The demo KairosBridge (apps/desktop/src/renderer/bridge.ts): the app's own
// ControlConnection and TerminalViews over the in-memory daemon. The caller
// passes those two classes (the Vite entry imports them from src, node tests
// from dist), so this file stays plain JavaScript.
//
// Unlike the shipping bridge (bridge/create.ts) it refuses no request type, so
// a lane can try a call before the allowlist has it; `allowlist` only warns.
import { createDemoDaemon } from "./demo-daemon.mjs";

/** The string the production-bundle check refuses (test/renderer.test.mjs). */
export const DEMO_MARKER = "kairos-demo-bridge";

export function createDemoBridge({ ControlConnection, TerminalViews, allowlist = null, warn = (message) => console.warn(message), ...options }) {
  const daemon = createDemoDaemon({ ...options, warn });
  const listeners = new Set();
  const control = new ControlConnection(daemon.open, (message) => { for (const listener of listeners) listener(message); });
  const terminals = new TerminalViews(daemon.open);
  const warned = new Set();
  const dispose = () => {
    terminals.stop();
    control.close();
    listeners.clear();
    daemon.dispose();
  };
  const bridge = {
    daemon: { status: () => daemon.status(), ensureStarted: () => daemon.ensureStarted() },
    ksp: {
      call: (type, body) => {
        if (allowlist !== null && !allowlist.has(type) && !warned.has(type)) {
          warned.add(type);
          warn(`demo: ${type} is not on the desktop allowlist (bridge/create.ts CALLABLE_TYPES); the app would refuse it with E_IPC_DENIED`);
        }
        return control.call(type, body);
      },
      beginLoad: () => control.beginLoad(),
      onEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      openTerminal: (key) => terminals.openTerminal(key),
    },
    security: { report: async () => ({ bridge: DEMO_MARKER }) },
    dispose,
  };
  return { bridge, daemon, dispose };
}
