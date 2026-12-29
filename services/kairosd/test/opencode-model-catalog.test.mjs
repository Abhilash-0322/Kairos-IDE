import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { catalogSources, ModelCatalog, parseOpencodeModels } from "../dist/model-catalog.js";

test("OpenCode model IDs retain nested provider names and free suffixes", () => {
  const raw = "Fetching models...\nopenrouter/anthropic/claude:free\r\nopencode/example-free\n" +
    "opencode/example-free\n--bad/model\nnot a model\nhttps://example.com\n";
  assert.deepEqual(parseOpencodeModels(raw), [
    { model: "opencode/example-free", label: "opencode/example-free", efforts: [] },
    { model: "openrouter/anthropic/claude:free", label: "openrouter/anthropic/claude:free", efforts: [] },
  ]);
});

test("OpenCode keeps native models when a large router catalog exceeds the wire limit", () => {
  const raw = [...Array.from({ length: 520 }, (_, i) => `openrouter/vendor/model-${i}`), "opencode/new-free"].join("\n");
  const models = parseOpencodeModels(raw);
  assert.equal(models.length, 500);
  assert.equal(models[0].model, "opencode/new-free");
});

test("OpenCode discovery runs the installed CLI without updates and refreshes after a change", { skip: process.platform === "win32" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kairos-opencode-models-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const binary = join(home, "opencode");
  const write = (model) => {
    writeFileSync(binary, `#!/usr/bin/env node
if (process.argv.slice(2).join(" ") !== "models" || process.env.OPENCODE_DISABLE_AUTOUPDATE !== "true") process.exit(2);
console.log(${JSON.stringify(model)});
`);
    chmodSync(binary, 0o755);
  };
  write("opencode/first");
  const env = { HOME: home, PATH: [home, dirname(process.execPath)].join(delimiter) };
  const source = catalogSources({ env, systemDirs: [] }).find((s) => s.provider === "opencode");
  assert.ok(source);
  const catalog = new ModelCatalog([source]);
  assert.equal((await catalog.list()).providers[0].models[0].model, "opencode/first");
  write("opencode/second-longer");
  assert.equal((await catalog.list()).providers[0].models[0].model, "opencode/second-longer");
  writeFileSync(binary, "#!/usr/bin/env node\nprocess.exit(1);\n");
  const stale = (await catalog.list()).providers[0];
  assert.equal(stale.models[0].model, "opencode/second-longer");
  assert.equal(stale.stale, true);
});
