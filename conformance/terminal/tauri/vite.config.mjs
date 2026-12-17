// Bundles the harness page (web/) for the WKWebView harness. The job modules
// in conformance/terminal/ import Node built-ins; each is aliased to a browser
// shim in web/shims/, so the same job source runs in Electron and WKWebView.
// The xterm packages resolve from apps/desktop, the pins the product ships.
// Run with apps/desktop's Vite: see run.mjs. Plain object, so this file needs
// no `vite` import resolvable from here.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRequire = createRequire(new URL("../../../apps/desktop/package.json", import.meta.url));
const packageDir = (name) => dirname(desktopRequire.resolve(`${name}/package.json`));
const shim = (name) => `${here}/web/shims/${name}.mjs`;

// index.html carries the product CSP as a meta tag. It is read at build time
// from app.security.csp of the product config, or of the tauri.conf.json that
// KAI_WK_CSP_CONFIG names (for example a branch's config, extracted with
// `git show <commit>:apps/desktop/src-tauri/tauri.conf.json`).
export const cspConfigPath = process.env.KAI_WK_CSP_CONFIG || `${here}/../../../apps/desktop/src-tauri/tauri.conf.json`;
export const productCsp = () => {
  const csp = JSON.parse(readFileSync(cspConfigPath, "utf8")).app?.security?.csp;
  if (typeof csp !== "string" || csp.length === 0) throw new Error(`${cspConfigPath} has no app.security.csp string`);
  return csp;
};
const escapeAttr = (text) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

export default {
  root: `${here}/web`,
  base: "./",
  clearScreen: false,
  logLevel: "warn",
  plugins: [{ name: "kai-wk-csp", transformIndexHtml: (html) => html.replace("%KAI_WK_CSP%", escapeAttr(productCsp())) }],
  resolve: {
    alias: [
      { find: /^node:fs$/, replacement: shim("fs") },
      { find: /^node:crypto$/, replacement: shim("crypto") },
      { find: /^node:path$/, replacement: shim("path") },
      { find: /^node:url$/, replacement: shim("url") },
      { find: /^node:module$/, replacement: shim("module") },
      { find: /^@xterm\/xterm$/, replacement: packageDir("@xterm/xterm") },
      { find: /^@xterm\/xterm\/css\/xterm\.css$/, replacement: `${packageDir("@xterm/xterm")}/css/xterm.css` },
      { find: /^@xterm\/addon-webgl$/, replacement: packageDir("@xterm/addon-webgl") },
      // @codemirror/view exports no package.json; alias its ESM entry.
      { find: /^@codemirror\/view$/, replacement: `${dirname(desktopRequire.resolve("@codemirror/view"))}/index.js` },
    ],
  },
  build: {
    outDir: `${here}/dist-web`,
    emptyOutDir: true,
    target: "esnext",
    minify: false,
    sourcemap: true,
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 8192,
    rollupOptions: { input: { index: `${here}/web/index.html`, open: `${here}/web/open.html` } },
  },
};
