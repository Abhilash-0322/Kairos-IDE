import assert from "node:assert/strict";
import { test } from "node:test";
import { collectSystemInfo } from "../result-schema/system-info.mjs";
import { validateResult } from "../result-schema/validate.mjs";

test("the collector emits schema-valid JSON from this machine", () => {
  const info = collectSystemInfo();
  assert.deepEqual(validateResult(info), { valid: true, errors: [] });
  assert.equal(info.platform.os, process.platform);
  assert.equal(info.platform.arch, process.arch);
  assert.equal(info.platform.runtime.node, process.versions.node);
});

test("the windows-2025 lane is labeled a proxy, never a Windows 11 result", () => {
  const previous = process.env.KAIROS_LANE;
  process.env.KAIROS_LANE = "windows-2025";
  try {
    assert.equal(collectSystemInfo().platform.proxyFor, "windows-11-x64");
  } finally {
    if (previous === undefined) {
      delete process.env.KAIROS_LANE;
    } else {
      process.env.KAIROS_LANE = previous;
    }
  }
});
