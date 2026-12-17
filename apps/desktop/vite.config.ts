import { defineConfig } from "vite";

// The Tauri dev window loads this server (src-tauri/tauri.conf.json
// build.devUrl), so the port is fixed and a busy port fails instead of moving.
export default defineConfig({
  base: "./",
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  build: { outDir: "dist-renderer", emptyOutDir: true },
});
