import { renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

// mobile.html is the source name so it cannot collide with the desktop
// index.html; the built page is index.html, which both the static server and
// the Tauri iOS app (tauri.ios.conf.json frontendDist) load at "/".
const OUT_DIR = "dist/mobile-web";
const asIndexHtml: Plugin = {
  name: "kairos-mobile-index",
  apply: "build",
  closeBundle() {
    const out = resolve(import.meta.dirname, OUT_DIR);
    renameSync(join(out, "mobile.html"), join(out, "index.html"));
  },
};

// The phone prototype: mobile.html over the demo bridge, built to dist/mobile-web/
// and served by scripts/serve-mobile.mjs for Add to Home Screen. The desktop
// renderer build (vite.config.ts) is unchanged.
export default defineConfig({
  base: "./",
  clearScreen: false,
  publicDir: "mobile-public",
  plugins: [asIndexHtml],
  build: {
    outDir: OUT_DIR,
    emptyOutDir: true,
    rollupOptions: { input: { index: "mobile.html" } },
  },
});
