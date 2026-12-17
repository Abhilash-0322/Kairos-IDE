// Negative controls for SC7. Each violation-* fixture mirrors a real repo path
// and must fail lint; each allowed-* fixture must pass, so rules cannot overreach.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const fixtures = join(repoRoot, "scripts/test/boundary-fixtures");
const oxlint = join(repoRoot, "node_modules/oxlint/bin/oxlint");

function lint(fixture) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-boundary-"));
  try {
    cpSync(join(fixtures, fixture), dir, { recursive: true });
    cpSync(join(repoRoot, ".oxlintrc.json"), join(dir, ".oxlintrc.json"));
    return spawnSync(process.execPath, [oxlint, "--deny-warnings", "--format", "unix", "."], { cwd: dir, encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const cases = readdirSync(fixtures);

test("every boundary rule has negative and positive controls", () => {
  assert.ok(cases.filter((name) => name.startsWith("violation-")).length >= 4);
  assert.ok(cases.filter((name) => name.startsWith("allowed-")).length >= 4);
});

for (const fixture of cases) {
  if (fixture.startsWith("violation-")) {
    test(`${fixture} fails lint on an import rule`, () => {
      const run = lint(fixture);
      assert.equal(run.status, 1, `expected a lint failure:\n${run.stdout}${run.stderr}`);
      assert.match(run.stdout, /no-restricted-imports|no-require-imports/);
    });
  } else {
    test(`${fixture} passes lint`, () => {
      const run = lint(fixture);
      assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    });
  }
}
