// The Windows package's settings (KAI-240). Building a real installer needs Windows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { repoVersion } from "../../../scripts/version.mjs";
import { packageWindows, parse, windowsBuildConfig } from "../scripts/package-windows.mjs";

test("the installer is NSIS for this user only, and carries no service payload", () => {
  assert.deepEqual(windowsBuildConfig({ version: "1.2.3" }), { version: "1.2.3", bundle: { targets: ["nsis"], windows: { nsis: { installMode: "currentUser" } } } });
});

test("packaging refuses another system", { skip: process.platform === "win32" }, async () => {
  await assert.rejects(packageWindows({ version: "1.2.3", out: "/nonexistent" }), /builds on Windows only/);
});

test("the Git tags give the version unless one is typed (KAI-342)", () => {
  const { version } = repoVersion(fileURLToPath(new URL("../../..", import.meta.url)));
  assert.equal(parse([]).version, version);
  assert.equal(parse(["--out", "local"]).version, version);
  assert.equal(parse(["--version", "1.2.3"]).version, "1.2.3");
  assert.throws(() => parse(["--version", "next"]), /usage: package-windows\.mjs \[--version <semver>\]/);
});
