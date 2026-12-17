// The Linux package's settings (KAI-240). Building and unpacking a real .deb needs Linux.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CLI_WRAPPER, DEB_DEPENDS, dependencyNames, linuxBuildConfig, packageLinux } from "../scripts/package-linux.mjs";

test("the .deb carries the service payload, its dependencies and the CLI", () => {
  const { version, bundle } = linuxBuildConfig({ version: "1.2.3", cliWrapper: "/tmp/kairos" });
  assert.equal(version, "1.2.3");
  assert.deepEqual(bundle.targets, ["deb"]);
  assert.deepEqual(bundle.resources, { "../build/daemon/": "daemon/" });
  assert.deepEqual(bundle.linux.deb.files, { "/usr/bin/kairos": "/tmp/kairos" });
  for (const name of ["libwebkit2gtk-4.1-0", "libstdc++6", "git"]) assert.ok(bundle.linux.deb.depends.includes(name), name);
  assert.match(CLI_WRAPPER, /^#!\/bin\/sh\n[\s\S]*\/usr\/lib\/Kairos\/daemon\/bin\/kairos "\$@"\n$/);
});

test("dependency names read back without versions or alternatives", () => {
  assert.deepEqual(dependencyNames("libc6 (>= 2.39), git, a | b"), ["libc6", "git", "a"]);
  assert.equal(new Set(dependencyNames(DEB_DEPENDS.join(", "))).size, DEB_DEPENDS.length);
});

test("packaging refuses another system", { skip: process.platform === "linux" }, async () => {
  await assert.rejects(packageLinux({ version: "1.2.3", out: "/nonexistent" }), /builds on Linux only/);
});
