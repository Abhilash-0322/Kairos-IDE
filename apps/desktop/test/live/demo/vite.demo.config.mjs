// Dev-only Vite config for the demo (KAI-091 lane 7): the normal renderer
// config plus one redirect, so main.tsx gets the in-memory demo bridge where it
// imports the Tauri one. Neither vite.config.ts nor any file under src changes.
//
//   pnpm --filter @kairos/desktop exec vite --config test/live/demo/vite.demo.config.mjs
//   open http://127.0.0.1:5199/test/live/demo/index.html
import { fileURLToPath } from "node:url";
import { mergeConfig } from "vite";
import base from "../../../vite.config.ts";

const appRoot = fileURLToPath(new URL("../../../", import.meta.url));
const entry = fileURLToPath(new URL("./demo-entry.ts", import.meta.url));

function demoBridge() {
  return {
    name: "kairos-demo-bridge",
    enforce: "pre",
    config(_config, { command }) {
      if (command !== "serve") throw new Error("vite.demo.config.mjs is dev-only: the demo bridge never enters a build");
    },
    resolveId(source, importer) {
      return source === "./bridge/tauri-entry.js" && importer?.split("?")[0].endsWith("/src/renderer/main.tsx") ? entry : null;
    },
  };
}

export default mergeConfig(base, {
  root: appRoot,
  // Its own cache, so a running `tauri dev` keeps its pre-bundled dependencies.
  cacheDir: `${appRoot}node_modules/.vite-demo`,
  server: { host: "127.0.0.1", port: 5199, strictPort: false },
  // Scan the demo page up front, so the first load never reloads for a late dependency.
  optimizeDeps: { entries: ["test/live/demo/index.html"] },
  plugins: [demoBridge()],
});
