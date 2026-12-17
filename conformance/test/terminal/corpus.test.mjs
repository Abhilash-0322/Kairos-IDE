// KAI-007 SC1 / M3-C1: the corpus is complete and pinned, and holds no secrets.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CORPUS_DIR, loadFixture, readIndex, REQUIRED_COVERAGE, sha256, streamBytes } from "../../terminal/corpus.mjs";

const index = readIndex();

test("every corpus file is pinned in index.json, and nothing else is", () => {
  const files = readdirSync(CORPUS_DIR).filter((f) => f.endsWith(".json") && f !== "index.json").sort();
  assert.deepEqual(index.fixtures.map((e) => e.file).sort(), files);
});

for (const entry of index.fixtures) {
  test(`${entry.file} matches its pinned digests and declares its program`, () => {
    const { fixture, events, fileSha256 } = loadFixture(entry);
    assert.equal(fileSha256, entry.sha256, "file digest changed; re-run tools/pin-corpus.mjs only for an intended change");
    assert.equal(sha256(streamBytes(events)), entry.stream_sha256, "stream digest changed");
    assert.ok(fixture.program?.name && fixture.program?.version, "program name and version are recorded");
    assert.ok(fixture.purpose && fixture.catches?.length > 0, "purpose and named failures are stated");
    assert.equal(fixture.term, "xterm-256color");
    if (fixture.kind === "recorded") {
      assert.equal(fixture.platform, "darwin-arm64", "Phase 0 recordings are macOS arm64; ConPTY fixtures are Phase P (P.3)");
    }
  });
}

test("the corpus covers every M3-C1 category", () => {
  const covered = new Set(index.fixtures.flatMap((e) => e.covers));
  const missing = REQUIRED_COVERAGE.filter((c) => !covered.has(c));
  assert.deepEqual(missing, []);
});

const SECRET_PATTERNS = [
  ["e-mail address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ["macOS home path", /\/Users\/[A-Za-z0-9._-]+/],
  ["per-user temp path", /\/var\/folders\/[a-z0-9_]{2}\//],
  ["API key", /\bsk-[A-Za-z0-9_-]{12,}/],
  ["GitHub token", /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./],
  ["UUID", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
];

for (const entry of index.fixtures.filter((e) => e.kind === "recorded")) {
  test(`${entry.file} contains no secret-shaped strings`, () => {
    const { events } = loadFixture(entry);
    const text = Buffer.from(streamBytes(events)).toString("utf8");
    const raw = readFileSync(join(CORPUS_DIR, entry.file), "utf8");
    for (const [name, pattern] of SECRET_PATTERNS) {
      assert.equal(pattern.test(text), false, `${name} in the stream`);
      assert.equal(pattern.test(raw), false, `${name} in the file`);
    }
  });
}
