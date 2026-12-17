import { defineConfig } from "vite";

// The gateway serves this build from its remote-web/ payload (strategy 6.4),
// at the root of https://<mac>.ts.net:8443/ and at /pair, so asset URLs stay
// relative. dist-node/ is tsc's output for the node tests; dist/ ships.
export default defineConfig({
  base: "./",
  clearScreen: false,
  // One shell chunk (React plus xterm, about 175 kB gzipped) is expected; the service worker caches it.
  build: { outDir: "dist", emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 800 },
  resolve: { dedupe: ["react", "react-dom"] },
});
