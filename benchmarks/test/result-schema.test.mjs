import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CURRENT_SCHEMA_VERSION,
  fieldPaths,
  loadSchema,
  validateResult,
} from "../result-schema/validate.mjs";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const sample = () => readJson("../result-schema/samples/valid.json");
const lock = readJson(`../result-schema/result.v${CURRENT_SCHEMA_VERSION}.fields.json`);

const removedFields = (schema) => lock.fields.filter((field) => !fieldPaths(schema).includes(field));

function without(result, path) {
  const keys = path.split(".");
  const last = keys.pop();
  delete keys.reduce((node, key) => node[key], result)[last];
  return result;
}

test("a valid sample passes", () => {
  assert.deepEqual(validateResult(sample()), { valid: true, errors: [] });
});

for (const field of loadSchema().required) {
  test(`a sample missing ${field} fails`, () => {
    assert.equal(validateResult(without(sample(), field)).valid, false);
  });
}

for (const field of [
  "platform.os",
  "platform.arch",
  "platform.proxyFor",
  "hardware.model",
  "hardware.cpu",
  "hardware.gpu",
  "powerMode.source",
  "variance.method",
  "variance.value",
]) {
  test(`a sample missing nested ${field} fails`, () => {
    assert.equal(validateResult(without(sample(), field)).valid, false);
  });
}

test("an unknown top-level field fails", () => {
  assert.equal(validateResult({ ...sample(), extra: 1 }).valid, false);
});

test("suite-specific facts fit in labels", () => {
  const result = { ...sample(), labels: { corpusDigest: "sha256:abc", placerId: "p1", modelId: "m1" } };
  assert.equal(validateResult(result).valid, true);
});

test("a malformed commit fails", () => {
  assert.equal(validateResult({ ...sample(), commit: "19e98ca" }).valid, false);
});

test("a windows-2025 result must name its Windows 11 proxy", () => {
  const result = sample();
  result.platform.lane = "windows-2025";
  assert.equal(validateResult(result).valid, false);
  result.platform.proxyFor = "windows-11-x64";
  assert.equal(validateResult(result).valid, true);
});

test("variance method none requires a null value, and others require a number", () => {
  const result = sample();
  result.variance = { method: "none", sampleCount: 1, value: 0.2 };
  assert.equal(validateResult(result).valid, false);
  result.variance = { method: "stddev", sampleCount: 3, value: null };
  assert.equal(validateResult(result).valid, false);
});

test("an unknown schema version fails", () => {
  assert.equal(validateResult({ ...sample(), schemaVersion: 999 }).valid, false);
});

test("the consumer fixture pinned to version 1 still validates", () => {
  const consumer = readJson("../result-schema/samples/consumer-v1.json");
  assert.equal(consumer.schemaVersion, 1);
  assert.deepEqual(validateResult(consumer), { valid: true, errors: [] });
});

test("the schema version matches its field lock", () => {
  assert.equal(loadSchema().properties.schemaVersion.const, lock.schemaVersion);
});

test("no locked field was removed or renamed without a version bump", () => {
  assert.deepEqual(removedFields(loadSchema()), []);
});

test("negative control: renaming a field trips the version guard", () => {
  const schema = loadSchema();
  schema.properties.power = schema.properties.powerMode;
  delete schema.properties.powerMode;
  assert.ok(removedFields(schema).includes("powerMode"));
});
