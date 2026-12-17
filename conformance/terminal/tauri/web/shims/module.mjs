// node:module for xterm-jobs.mjs, which loads @xterm/xterm with createRequire
// from apps/desktop. Vite resolves the same package statically (vite.config.mjs).
//
// With params.renderer "webgl" (M13 section 9.5 Q2: "the Q1 check passes with
// WebGL on"), the jobs get a Terminal whose open() also loads the WebGL addon,
// so the unchanged job source runs on the WebGL renderer. A context loss is
// handled as the product will: dispose the addon, fall back to DOM.
import * as xterm from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";

export const webglStats = { opened: 0, loaded: 0, load_errors: 0, context_losses: 0 };

class WebglTerminal extends xterm.Terminal {
  open(parent) {
    super.open(parent);
    webglStats.opened += 1;
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        webglStats.context_losses += 1;
        addon.dispose();
      });
      this.loadAddon(addon);
      webglStats.loaded += 1;
    } catch {
      webglStats.load_errors += 1;
    }
  }
}

// params.prefocus (run.mjs --prefocus): each terminal takes keyboard focus as
// it opens, before any stream bytes, so a later click on an already focused
// terminal causes no focus change. A diagnostic for mismatch M1 (focus-in
// report before the vim-session click), off by default.
const withPrefocus = (Base) =>
  class extends Base {
    open(parent) {
      super.open(parent);
      this.focus();
    }
  };

const renderer = globalThis.__KAI_HARNESS?.renderer ?? "dom";
let Terminal = renderer === "webgl" ? WebglTerminal : xterm.Terminal;
if (globalThis.__KAI_HARNESS?.prefocus === true) Terminal = withPrefocus(Terminal);
const registry = { "@xterm/xterm": Terminal === xterm.Terminal ? xterm : { ...xterm, Terminal } };

export function createRequire() {
  return (id) => {
    if (!(id in registry)) throw new Error(`module shim: ${id} is not bundled`);
    return registry[id];
  };
}
