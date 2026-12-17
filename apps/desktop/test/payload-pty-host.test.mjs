// The payload's PTY host option (--pty-host rust|node): rust is the default and
// ships the kairos-pty binary with host_impl "portable-pty" (M13 section 4), so
// the node-pty stub host is left out; node ships the stub host and node-pty, as
// before the switch. The build itself is checked by the packaging run, not here.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildManifest, copyStubs, DEFAULT_PTY_HOST, ptyHostFrom } from "../scripts/assemble-daemon-payload.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "kai019-payload-"));
  dirs.push(dir);
  return dir;
};

test("the PTY host defaults to rust and accepts only node or rust", () => {
  assert.equal(DEFAULT_PTY_HOST, "rust");
  assert.equal(ptyHostFrom(undefined), "rust");
  assert.equal(ptyHostFrom("node"), "node");
  assert.equal(ptyHostFrom("rust"), "rust");
  assert.throws(() => ptyHostFrom("python"), /--pty-host must be node or rust, got python/);
});

test("node mode places the stub host; rust mode, the default, leaves it out", () => {
  const node = scratch();
  copyStubs(node, { ptyHost: "node" });
  assert.ok(existsSync(join(node, "kairos-pty", "main.js")));
  const explicit = scratch();
  copyStubs(explicit, { ptyHost: "rust" });
  const rust = scratch();
  copyStubs(rust);
  for (const dir of [explicit, rust]) {
    assert.ok(!existsSync(join(dir, "kairos-pty", "main.js")), dir);
  }
  for (const file of ["lib/common.js", "kairosd/main.js", "kairos-term/main.js", "bin/kairos-services.js", "bin/kairos-services"]) {
    assert.ok(existsSync(join(rust, file)), file);
  }
});

test("the manifest names the host implementation", async () => {
  const dir = scratch();
  copyStubs(dir);
  assert.equal((await buildManifest(dir, "0.0.1")).host_impl, "portable-pty");
  assert.equal((await buildManifest(dir, "0.0.1", "rust")).host_impl, "portable-pty");
  assert.equal((await buildManifest(dir, "0.0.1", "node")).host_impl, "node-pty");
});
