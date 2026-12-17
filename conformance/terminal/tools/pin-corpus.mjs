// Rebuilds corpus/index.json: one entry per fixture with its file digest, its
// generated-stream digest when it has one, the program and version, and what
// it exists to catch. Run after adding or re-recording a fixture; the corpus
// test then fails on any unpinned change.
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CORPUS_DIR, loadFixture, sha256, streamBytes } from "../corpus.mjs";

const entries = [];
for (const file of readdirSync(CORPUS_DIR).filter((f) => f.endsWith(".json") && f !== "index.json").sort()) {
  const { fixture, events, fileSha256 } = loadFixture({ file });
  const output = events.filter((e) => e.kind === "output");
  entries.push({
    file,
    sha256: fileSha256,
    stream_sha256: sha256(streamBytes(events)),
    kind: fixture.kind,
    program: fixture.program,
    platform: fixture.platform,
    covers: fixture.covers,
    catches: fixture.catches,
    events: events.length,
    resizes: events.length - output.length,
    bytes: output.reduce((n, e) => n + e.bytes.length, 0),
  });
}
writeFileSync(join(CORPUS_DIR, "index.json"), `${JSON.stringify({ format: 1, fixtures: entries }, null, 2)}\n`);
console.log(`pinned ${entries.length} fixtures`);
