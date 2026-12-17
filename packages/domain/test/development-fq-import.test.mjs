// KAI-110 lane 1: Focus Queue's real Kairos development.json (copied 2026-12-02 from
// ~/Library/Application Support/ECC Focus Queue/projects/kairos/) decodes, normalizes and re-encodes
// with every link, dependency, module, step state and contract preserved.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  APPLE_REFERENCE_EPOCH_SECONDS,
  appleSecondsToIso,
  encodeDevelopmentProcess,
  isoToAppleSeconds,
  parseDevelopmentProcess,
  parseFocusQueueProcess,
  processCounts,
  processDatePaths,
} from "../dist/development/index.js";

const text = readFileSync(new URL("./fixtures/fq-kairos-development.json", import.meta.url), "utf8");
const raw = JSON.parse(text);

const DATE_KEYS = new Set(["updatedAt", "ranAt", "signedAt"]);
/** The Focus Queue JSON with every date converted as the importer converts it. */
function convertDates(value, key = "") {
  if (Array.isArray(value)) return value.map((v) => convertDates(v));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, convertDates(v, k)]));
  return DATE_KEYS.has(key) && typeof value === "number" ? appleSecondsToIso(value) : value;
}

test("Apple reference seconds convert to ISO and back within a millisecond", () => {
  assert.equal(appleSecondsToIso(0), "2001-01-01T00:00:00.000Z");
  assert.equal(APPLE_REFERENCE_EPOCH_SECONDS, 978_307_200);
  for (const seconds of [816034602.389723, 817925900.272655, 815948870.78]) {
    assert.ok(Math.abs(isoToAppleSeconds(appleSecondsToIso(seconds)) - seconds) <= 0.0005);
  }
});

test("the FQ Kairos file decodes losslessly: counts, then deep equality after date conversion", () => {
  const process = parseFocusQueueProcess(text);
  assert.deepEqual(processCounts(process), {
    links: Object.keys(raw.links).length,
    dependencies: Object.keys(raw.dependencies).length,
    modules: raw.modules.length,
    steps: Object.keys(raw.steps).length,
    contracts: Object.keys(raw.contracts).length,
  });
  assert.ok(processCounts(process).links >= 100, "the fixture is the real file, not a stub");
  // Every field, key and value survives; only dates change representation. Link entries without a
  // step gain an explicit `step: null` (Swift omits nil); add that before comparing.
  const expected = convertDates(raw);
  for (const link of Object.values(expected.links)) if (!("step" in link)) link.step = null;
  assert.deepEqual(JSON.parse(JSON.stringify(process)), expected);
  // Each date path is ISO and converts back to the FQ seconds.
  for (const path of processDatePaths(process)) {
    const pick = (o) => path.split(".").reduce((v, k) => v[k], o);
    assert.ok(Math.abs(isoToAppleSeconds(pick(process)) - pick(raw)) <= 0.0005, path);
  }
});

test("the FQ Kairos file re-encodes canonically and decodes back to the same process", () => {
  const process = parseFocusQueueProcess(text);
  const encoded = encodeDevelopmentProcess(process);
  const again = parseDevelopmentProcess(encoded);
  assert.deepEqual(again, process);
  assert.equal(encodeDevelopmentProcess(again), encoded);
  assert.equal(again.moduleReviewOrder, "sequential");
  assert.equal(again.planningGuidelines, true);
  assert.deepEqual(again.artifactNames, { "technical-design.md": "technical-design-master-plan.md" });
  assert.equal(again.contracts.engineering.text, raw.contracts.engineering.text);
  assert.equal(again.contracts.orchestrator.sha256, raw.contracts.orchestrator.sha256);
  // A Kairos reader without the FQ date decoder refuses numeric dates rather than guessing.
  assert.throws(() => parseDevelopmentProcess(text), (e) => e.code === "malformed_file");
});
