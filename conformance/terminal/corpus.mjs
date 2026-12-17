// Corpus loading and digest pinning (KAI-007 SC1, M3-C1).
//
// A fixture is JSON with exact chunk boundaries and timing:
//   { format: 1, name, kind: "recorded" | "synthetic" | "generated", purpose,
//     catches: [named failures], covers: [M3-C1 categories],
//     program: { name, version }, platform, recorded_at, term, cols, rows,
//     events: [{ t, out: base64 } | { t, resize: [cols, rows] }] }
// "generated" fixtures hold a generator name and params instead of events,
// because their streams are megabytes (the size-cap fixture). index.json pins
// the sha256 of every fixture file and of every generated stream.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GENERATORS } from "./generators.mjs";

export const CORPUS_DIR = fileURLToPath(new URL("./corpus/", import.meta.url));

/** M3-C1 categories the corpus must cover on macOS. */
export const REQUIRED_COVERAGE = [
  "vim",
  "less",
  "htop",
  "codex",
  "claude-code",
  "fragmented-csi",
  "fragmented-osc",
  "fragmented-dcs",
  "resize-reflow",
  "wide-chars",
  "queries",
];

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function readIndex() {
  return JSON.parse(readFileSync(join(CORPUS_DIR, "index.json"), "utf8"));
}

/** Concatenated output bytes of an event list. */
export function streamBytes(events) {
  const parts = events.filter((e) => e.kind === "output").map((e) => e.bytes);
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Loads a fixture into stream events numbered from seq 1. */
export function loadFixture(entry) {
  const raw = readFileSync(join(CORPUS_DIR, entry.file));
  const fixture = JSON.parse(raw.toString("utf8"));
  let events;
  if (fixture.kind === "generated") {
    const generator = GENERATORS[fixture.generator];
    if (!generator) {
      throw new Error(`${entry.file}: unknown generator ${fixture.generator}`);
    }
    events = generator(fixture.params);
  } else {
    events = fixture.events.map((e) =>
      e.resize ? { kind: "resize", t: e.t, cols: e.resize[0], rows: e.resize[1] } : { kind: "output", t: e.t, bytes: new Uint8Array(Buffer.from(e.out, "base64")) },
    );
  }
  events = events.map((e, i) => ({ ...e, seq: i + 1, ...(e.kind === "output" ? { replay: false } : {}) }));
  return { fixture, events, fileSha256: sha256(raw) };
}

/** Writes a fixture object to JSON text, one event per line for readable diffs. */
export function fixtureText(fixture) {
  const { events, ...head } = fixture;
  if (!events) {
    return `${JSON.stringify(head, null, 2)}\n`;
  }
  const lines = events.map((e) => `    ${JSON.stringify(e)}`);
  const headText = JSON.stringify(head, null, 2).replace(/\n}$/, "");
  return `${headText},\n  "events": [\n${lines.join(",\n")}\n  ]\n}\n`;
}

/** Converts in-memory events to the fixture's stored form. */
export function storedEvents(events) {
  return events.map((e) => (e.kind === "resize" ? { t: e.t ?? 0, resize: [e.cols, e.rows] } : { t: e.t ?? 0, out: Buffer.from(e.bytes).toString("base64") }));
}
