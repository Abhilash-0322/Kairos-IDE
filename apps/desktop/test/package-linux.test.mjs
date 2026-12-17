// The Linux package's settings (KAI-240). Building and unpacking a real .deb needs Linux.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildManifest, normalizeLinuxPayloadModes, standardModes } from "../scripts/assemble-daemon-payload.mjs";
import { CLI_WRAPPER, DEB_DEPENDS, dependencyNames, linuxBuildConfig, packageLinux } from "../scripts/package-linux.mjs";

test("Linux payload modes match what Debian preserves", (t) => {
  const root = mkdtempSync(join(tmpdir(), "kairos-payload-modes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "main.js"), "main");
  writeFileSync(join(root, "bin", "kairos"), "#!/bin/sh\n");
  chmodSync(join(root, "main.js"), 0o664);
  chmodSync(join(root, "bin", "kairos"), 0o750);
  normalizeLinuxPayloadModes(root);
  assert.equal(statSync(join(root, "main.js")).mode.toString(8), "100644");
  assert.equal(statSync(join(root, "bin", "kairos")).mode.toString(8), "100755");
});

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

test("a checkout made under Ubuntu's umask gives the same manifest modes as any other (KAI-240)", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "kairos-modes-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  mkdirSync(join(out, "bin"));
  for (const [name, mode] of [["a.js", 0o664], ["b.js", 0o600], ["bin/run", 0o775], ["bin/own", 0o744], ["c.js", 0o644]]) {
    writeFileSync(join(out, name), name);
    chmodSync(join(out, name), mode);
  }
  standardModes(out);
  const modes = Object.fromEntries((await buildManifest(out, "1.2.3")).files.map((file) => [file.path, file.mode]));
  assert.deepEqual(modes, { "a.js": "100644", "b.js": "100644", "bin/own": "100755", "bin/run": "100755", "c.js": "100644" });
});
