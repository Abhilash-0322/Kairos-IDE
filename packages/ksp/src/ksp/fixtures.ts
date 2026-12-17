// The KSP v1 fixture set (M4 section 10 `fixtures/`) and the checks M4-C2
// and M4-C12 run over it, shared by packages/ksp's tests and kairosd's
// end-to-end tests.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "./jcs.js";
import { KSP_SCHEMA_DIR, type Direction, type KspRegistry } from "./registry.js";

export type ValidFixture = { file: string; type: string; direction: Direction; body: Record<string, unknown> };
export type InvalidFixture = ValidFixture & { expect: { code: "E_SCHEMA"; pointer: string; keyword: string } };
export type EnvelopeFixture = { file: string; valid: boolean; message: unknown };

function readDir<T>(dir: string): (T & { file: string })[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ ...(JSON.parse(readFileSync(join(dir, name), "utf8")) as T), file: name }));
}

export function loadFixtures(dir: string = KSP_SCHEMA_DIR): { valid: ValidFixture[]; invalid: InvalidFixture[]; envelope: EnvelopeFixture[] } {
  const base = join(dir, "fixtures");
  return {
    valid: readDir<ValidFixture>(join(base, "valid")),
    invalid: readDir<InvalidFixture>(join(base, "invalid")),
    envelope: [
      ...readDir<{ message: unknown }>(join(base, "envelope", "valid")).map((f) => ({ ...f, valid: true })),
      ...readDir<{ message: unknown }>(join(base, "envelope", "invalid")).map((f) => ({ ...f, valid: false })),
    ],
  };
}

/**
 * M4-C2 at the library level: every valid fixture is accepted and re-encodes
 * equal under RFC 8785 after a wire round trip; every invalid one fails with
 * the fixture's pointer and keyword. Returns one line per failure.
 */
export function checkFixtures(registry: KspRegistry, fixtures = loadFixtures()): string[] {
  const failures: string[] = [];
  for (const fixture of fixtures.valid) {
    const violation = registry.validateBody(fixture.type, fixture.direction, fixture.body);
    if (violation !== null) failures.push(`${fixture.file}: valid fixture rejected at ${violation.pointer} (${violation.keyword})`);
    const wire = JSON.parse(JSON.stringify(fixture.body)) as unknown;
    if (canonicalize(wire) !== canonicalize(fixture.body)) failures.push(`${fixture.file}: not equal under RFC 8785 after a round trip`);
  }
  for (const fixture of fixtures.invalid) {
    const violation = registry.validateBody(fixture.type, fixture.direction, fixture.body);
    if (violation === null) failures.push(`${fixture.file}: invalid fixture accepted`);
    else if (violation.pointer !== fixture.expect.pointer || violation.keyword !== fixture.expect.keyword) {
      failures.push(`${fixture.file}: failed at ${violation.pointer} (${violation.keyword}), expected ${fixture.expect.pointer} (${fixture.expect.keyword})`);
    }
  }
  return failures;
}

/** A small deterministic PRNG, so a failing M4-C12 trial can be replayed by seed. */
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * M4-C12: adds `count` unknown fields at random object depths. Maps whose
 * keys are data, not fields (`env`), are skipped: a new key there is a new
 * entry, not an unknown field.
 */
export function withUnknownFields(body: Record<string, unknown>, random: () => number, count = 3): Record<string, unknown> {
  const copy = structuredClone(body);
  const objects: Record<string, unknown>[] = [];
  const walk = (node: unknown, key: string | null) => {
    if (typeof node !== "object" || node === null) return;
    if (Array.isArray(node)) {
      node.forEach((child) => walk(child, null));
      return;
    }
    if (key === "env") return;
    objects.push(node as Record<string, unknown>);
    for (const [name, child] of Object.entries(node)) walk(child, name);
  };
  walk(copy, null);
  const values: unknown[] = [7, "unknown", true, null, { nested: [1, { deep: "x" }] }, ["a", 2]];
  for (let i = 0; i < count; i += 1) {
    const target = objects[Math.floor(random() * objects.length)]!;
    target[`zz_unknown_${i}_${Math.floor(random() * 1e6)}`] = values[Math.floor(random() * values.length)];
  }
  return copy;
}
