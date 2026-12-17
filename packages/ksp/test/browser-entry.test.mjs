// @kairos/ksp/browser and @kairos/ksp/browser/schemas load in a webview (M13
// section 9.3): their built import graph names no module outside the package,
// and the code runs in a sandbox that has only what a browser gives (no Buffer,
// process, require, or Node modules). Bundling with Vite is recorded separately
// in the KAI-078 evidence; this test keeps the property from regressing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const ENTRIES = ["./browser", "./browser/schemas"];
// The keyword must not follow a `.`: the registry's type list holds strings such as "library.export".
const SPECIFIER = /(?<![.\w$])(?:import|export)\s*(?:[^"';]*?\sfrom\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

/** Every built file an entry reaches, with each import specifier it uses. */
function graph(entry) {
  const seen = new Map();
  const visit = (file) => {
    if (seen.has(file)) return;
    const code = readFileSync(file, "utf8");
    const specifiers = [...code.matchAll(SPECIFIER)].map((m) => m[1] ?? m[2]);
    seen.set(file, { code, specifiers });
    for (const specifier of specifiers) if (specifier.startsWith(".")) visit(join(dirname(file), specifier));
  };
  visit(join(root, manifest.exports[entry].default));
  return seen;
}

/** Code with comments and string contents blanked, so prose about Buffer does not count. */
function codeOnly(code) {
  return code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
}

test("the browser entries import only files inside the package and use no Node globals", () => {
  for (const entry of ENTRIES) {
    assert.ok(manifest.exports[entry], `package.json exports ${entry}`);
    const files = graph(entry);
    for (const [file, { code, specifiers }] of files) {
      const name = relative(root, file);
      for (const specifier of specifiers) {
        assert.ok(specifier.startsWith("./") || specifier.startsWith("../"), `${name} imports ${specifier}`);
        assert.ok(!relative(root, join(dirname(file), specifier)).startsWith(".."), `${name} reaches outside the package: ${specifier}`);
      }
      const bare = codeOnly(code);
      for (const global of ["Buffer", "process", "require", "__dirname", "__filename", "import.meta", "setImmediate"]) {
        assert.ok(!new RegExp(`(?<![\\w$.])${global.replace(".", "\\.")}(?![\\w$])`).test(bare), `${name} uses ${global}`);
      }
    }
    if (entry === "./browser") {
      const names = [...files.keys()].map((file) => relative(root, file)).sort();
      for (const nodeOnly of ["dist/pty/frame.js", "dist/schema-core.js", "dist/ksp/registry.js", "dist/ksp/client.js", "dist/ksp/node-transport.js", "dist/ksp/jcs.js", "dist/ksp/fixtures.js"]) {
        assert.ok(!names.includes(nodeOnly), `${entry} must not reach ${nodeOnly}`);
      }
    }
  }
});

// Runs in a child with vm modules enabled. It links the built entries in a
// fresh context whose globals are only browser ones, refuses any import that
// leaves the package, then drives the codec, registry, and client end to end.
const SANDBOX = String.raw`
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
const [root, browser, schemas] = process.argv.slice(1);
const context = vm.createContext({ TextEncoder, TextDecoder, queueMicrotask, setTimeout, clearTimeout, console });
const cache = new Map();
const load = (file) => {
  if (!cache.has(file)) cache.set(file, new vm.SourceTextModule(readFileSync(file, "utf8"), { identifier: file, context }));
  return cache.get(file);
};
const link = (specifier, from) => {
  if (!specifier.startsWith(".")) throw new Error("import outside the package: " + specifier);
  const file = resolve(dirname(from.identifier), specifier);
  if (!file.startsWith(root)) throw new Error("import outside the package: " + specifier);
  return load(file);
};
const run = async (file) => { const m = load(file); await m.link(link); await m.evaluate(); return m.namespace; };
const web = await run(browser);
const { kspBrowserRegistry } = await run(schemas);
for (const name of ["Buffer", "process", "require"]) if (vm.runInContext("typeof " + name, context) !== "undefined") throw new Error(name + " leaked into the sandbox");
const registry = kspBrowserRegistry();
const channel = { onmessage: null };
const sent = [];
const transport = new web.ChannelTransport({ channel, send: async (bytes) => void sent.push(bytes), close() {} });
const hello = JSON.parse(process.env.HELLO);
const client = new web.KspClientCore(transport, { registry, preauthenticated: { hello } });
const pending = client.request("session.list", {});
await new Promise((r) => setTimeout(r, 0));
const [frame] = new web.FrameDecoder().push(sent[0]);
const request = web.parseControlBody(frame.body);
const reply = web.encodeControl({ v: 1, kind: "res", id: request.id, type: "session.list", ok: false, error: { code: "E_INTERNAL", message: "x", retryable: false } });
channel.onmessage(reply.buffer);
const response = await pending;
process.stdout.write(JSON.stringify({ type: request.type, ok: response.ok, violations: client.violations.length, rows: registry.rows.length }));
`;

test("the browser entries run in a sandbox with only browser globals: codec, bundled registry, and client end to end", (t) => {
  const hello = JSON.parse(readFileSync(join(root, "schema/ksp/v1/fixtures/valid/hello.response.1.json"), "utf8"));
  const result = spawnSync(process.execPath, ["--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e", SANDBOX, "--",
    root, join(root, manifest.exports["./browser"].default), join(root, manifest.exports["./browser/schemas"].default)], {
    encoding: "utf8", env: { ...process.env, HELLO: JSON.stringify(hello.body ?? hello) }, timeout: 60_000,
  });
  t.diagnostic(result.stderr.trim());
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.type, "session.list");
  assert.equal(out.ok, false);
  assert.equal(out.violations, 0, "the relay's hello result and the error response validate against the bundled schemas");
  assert.ok(out.rows > 0);
});

test("the bundled schema documents match schema/ksp/v1 on disk", async () => {
  const { schemaDocumentsSource } = await import(new URL("../scripts/gen-schema-documents.mjs", import.meta.url).href);
  const committed = readFileSync(join(root, "src/ksp/schema-documents.generated.ts"), "utf8");
  assert.equal(committed, schemaDocumentsSource(), "regenerate with node packages/ksp/scripts/gen-schema-documents.mjs");
});
