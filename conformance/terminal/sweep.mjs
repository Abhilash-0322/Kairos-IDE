// Cut-point sweep (KAI-007 SC3, SC4, SC5; M3-C3, C4, C5).
//
// For one fixture: every chunk boundary is a cut point (or 500 seeded points
// when the fixture has more than 10,000 chunks), plus forced cuts at byte
// offsets inside CSI, OSC, DCS, SOS/PM/APC, ESC, and multibyte UTF-8, inside
// synchronized-output blocks, and at alternate-screen entry and exit. A forced
// cut splits the chunk it lands in, which is a legal chunking of the same
// byte stream. At each cut the model snapshots; the snapshot is restored into
// a fresh terminal and compared cell by cell (static), and for continuation
// cuts the remaining tail is applied and compared with the uninterrupted
// terminal at seeded checkpoints and at the end.
//
// CLI: node conformance/terminal/sweep.mjs [--fixture <file>] [--cut <n>] [--out <json>]
//        [--serializer addon-serialize|extended] [--quick]
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { captureState, compareStates, formatMismatches } from "./comparator.mjs";
import { loadFixture, readIndex, streamBytes } from "./corpus.mjs";
import { createHeadlessAdapter, openModel, probe, referenceTerminal, testing, writeAsync } from "./harness.mjs";

const MAX_BOUNDARY_CUTS = 10_000;
const SEEDED_CUTS = 500;

function rng(seed) {
  let s = seed >>> 0 || 1;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % n;
  };
}

function pick(list, count, next) {
  if (list.length <= count) return [...list];
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = next(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, count);
}

const { ParserState } = testing;
const STATE_LABEL = new Map([
  [ParserState.ESCAPE, "esc"],
  [ParserState.ESCAPE_INTERMEDIATE, "esc"],
  [ParserState.CSI_ENTRY, "csi"],
  [ParserState.CSI_PARAM, "csi"],
  [ParserState.CSI_INTERMEDIATE, "csi"],
  [ParserState.CSI_IGNORE, "csi"],
  [ParserState.OSC_STRING, "osc"],
  [ParserState.DCS_ENTRY, "dcs"],
  [ParserState.DCS_PARAM, "dcs"],
  [ParserState.DCS_IGNORE, "dcs"],
  [ParserState.DCS_INTERMEDIATE, "dcs"],
  [ParserState.DCS_PASSTHROUGH, "dcs"],
  [ParserState.SOS_PM_APC_STRING, "string"],
]);

function indexOfAll(haystack, needle) {
  const found = [];
  const text = Buffer.from(haystack).toString("latin1");
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) found.push(at);
  return found;
}

/** Byte offsets (cut after `offset` bytes) for each hard place in the stream. */
export function forcedOffsets(bytes) {
  const categories = { csi: [], osc: [], dcs: [], string: [], esc: [], utf8: [], sync: [], "alt-edge": [] };
  const tracker = new testing.GroundTracker();
  const one = new Uint8Array(1);
  for (let i = 0; i < bytes.length; i++) {
    one[0] = bytes[i];
    tracker.feed(one);
    const offset = i + 1;
    const label = STATE_LABEL.get(tracker.state);
    if (label) categories[label].push(offset);
    if (tracker.utf8Pending.length > 0) categories.utf8.push(offset);
  }
  const opens = indexOfAll(bytes, "\x1b[?2026h");
  const closes = indexOfAll(bytes, "\x1b[?2026l");
  for (const open of opens) {
    const close = closes.find((c) => c > open) ?? bytes.length;
    for (let o = open + 8; o < close; o += Math.max(1, Math.floor((close - open) / 16))) categories.sync.push(o);
  }
  for (const seq of ["\x1b[?1049h", "\x1b[?1049l", "\x1b[?1047h", "\x1b[?1047l", "\x1b[?47h", "\x1b[?47l"]) {
    for (const at of indexOfAll(bytes, seq)) categories["alt-edge"].push(at, at + seq.length);
  }
  return categories;
}

/** Splits events so every requested stream offset is an event boundary. Returns cut indices. */
function splitAt(events, offsets) {
  const wanted = [...new Set(offsets)].sort((a, b) => a - b);
  const out = [];
  const boundaryAt = new Map(); // stream offset -> number of events before it
  let streamAt = 0;
  let w = 0;
  for (const event of events) {
    if (event.kind !== "output") {
      out.push(event);
      continue;
    }
    let start = 0;
    while (w < wanted.length && wanted[w] <= streamAt) w++;
    while (w < wanted.length && wanted[w] < streamAt + event.bytes.length) {
      const cut = wanted[w] - streamAt;
      if (cut > start) {
        out.push({ ...event, bytes: event.bytes.subarray(start, cut) });
        start = cut;
      }
      boundaryAt.set(wanted[w], out.length);
      w++;
    }
    out.push({ ...event, bytes: event.bytes.subarray(start) });
    streamAt += event.bytes.length;
  }
  return { events: out.map((e, i) => ({ ...e, seq: i + 1 })), boundaryAt };
}

/**
 * Marks boundaries where the engine's UTF-8 decoder holds nothing. xterm's
 * decoder is chunk-sensitive (finding F2), so a reference terminal must see
 * the model's own chunk boundaries; runs are merged only across clean ones.
 */
function cleanBoundaries(events) {
  const tracker = new testing.GroundTracker();
  return events.map((e) => {
    if (e.kind === "output") tracker.feed(e.bytes);
    return tracker.utf8Pending.length === 0;
  });
}

const MAX_RUN = 65536;

async function feedRange(term, events, from, to, clean) {
  // Writes events [from, to): merges a run only across clean boundaries and below
  // InputHandler's 131,072-byte slice, so decoding matches per-event writes.
  let run = [];
  let runBytes = 0;
  const flush = async () => {
    if (run.length === 0) return;
    const total = run.reduce((n, b) => n + b.length, 0);
    const joined = new Uint8Array(total);
    let at = 0;
    for (const b of run) {
      joined.set(b, at);
      at += b.length;
    }
    run = [];
    runBytes = 0;
    await writeAsync(term, joined);
  };
  for (let i = from; i < to; i++) {
    const e = events[i];
    if (e.kind === "resize") {
      await flush();
      await writeAsync(term, "");
      term.resize(e.cols, e.rows);
    } else {
      if (runBytes + e.bytes.length > MAX_RUN) await flush();
      run.push(e.bytes);
      runBytes += e.bytes.length;
      if (!clean[i]) await flush();
    }
  }
  await flush();
}

/**
 * Sweeps one fixture. Options:
 *  serializer: content serializer for the adapter.
 *  restore: (meta, payload) => Promise<terminal> to restore into; default headless.
 *  onlyCut: a single cut index to run (reproduction).
 *  quick: forced cuts plus 40 seeded boundaries, 40 continuations (CI lane).
 */
export async function sweepFixture(entry, options = {}) {
  const seed = options.seed ?? 20261110;
  const next = rng(seed);
  const { fixture, events: original } = loadFixture(entry);
  const bytes = streamBytes(original);
  const forced = options.skipForced ? {} : forcedOffsets(bytes);
  const forcedPer = options.forcedPerCategory ?? (options.quick ? 6 : 25);
  const forcedPicked = Object.fromEntries(Object.entries(forced).map(([k, list]) => [k, pick(list, forcedPer, next)]));
  const { events, boundaryAt } = splitAt(original, Object.values(forcedPicked).flat());
  const clean = cleanBoundaries(events);

  const cutLabels = new Map();
  const boundaries = Array.from({ length: events.length + 1 }, (_, i) => i);
  const naturalLimit = options.boundaryLimit ?? (options.quick ? 40 : events.length > MAX_BOUNDARY_CUTS ? SEEDED_CUTS : Infinity);
  for (const cut of pick(boundaries, naturalLimit, next)) cutLabels.set(cut, "boundary");
  for (const [category, offsets] of Object.entries(forcedPicked)) {
    for (const offset of offsets) {
      const cut = boundaryAt.get(offset);
      if (cut !== undefined) cutLabels.set(cut, `forced:${category}@${offset}`);
    }
  }
  let cuts = [...cutLabels.keys()].sort((a, b) => a - b);
  if (options.onlyCut !== undefined) cuts = cuts.filter((c) => c === options.onlyCut);
  const continuationLimit = options.continuationLimit ?? (options.quick ? 40 : SEEDED_CUTS);
  const forcedCuts = cuts.filter((c) => cutLabels.get(c).startsWith("forced"));
  const continuationCuts = new Set([...forcedCuts, ...pick(cuts.filter((c) => !forcedCuts.includes(c)), Math.max(0, continuationLimit - forcedCuts.length), next)]);

  // Uninterrupted reference states at seeded checkpoints and at the end.
  const checkpointList = [...new Set([...pick(boundaries.slice(1), options.quick ? 2 : 6, next), events.length])].sort((a, b) => a - b);
  const reference = await (options.makeReference ?? referenceTerminal)(fixture.cols, fixture.rows);
  const checkpoints = new Map();
  let fedTo = 0;
  for (const point of checkpointList) {
    await feedRange(reference, events, fedTo, point, clean);
    fedTo = point;
    checkpoints.set(point, captureState(reference, probe));
  }

  const adapter = createHeadlessAdapter({ contentSerializer: options.serializer ?? "extended", disabledRestore: options.disabledRestore ?? [] });
  const model = openModel(adapter, fixture.cols, fixture.rows);
  const restore =
    options.restore ??
    (async (meta, payload) => {
      const term = referenceTerminal(meta.cols, meta.rows);
      await writeAsync(term, payload);
      return term;
    });
  const failures = [];
  const result = { fixture: entry.file, events: events.length, cuts: cuts.length, forced: {}, continuation: 0, static_failures: 0, continuation_failures: 0, unfaithful: 0, parity: 0, parity_failures: 0, failures };
  for (const [category, offsets] of Object.entries(forcedPicked)) result.forced[category] = offsets.length;

  let applied = 0;
  for (const cut of cuts) {
    for (; applied < cut; applied++) await model.apply(events[applied]);
    const label = cutLabels.get(cut);
    // R4: the tracker must agree with the engine's private parser state at every cut.
    const engineParser = testing.readParserState(model.engineTerminal);
    const tracked = model.trackerProbe;
    if (engineParser.state !== tracked.state || engineParser.utf8Interim.join() !== tracked.utf8Interim.join()) {
      result.tracker_failures = (result.tracker_failures ?? 0) + 1;
      failures.push({ cut, label, kind: "tracker", engine: engineParser, tracker: tracked });
    }
    const snapshot = await model.snapshot({ maxBytes: options.maxBytes ?? 8_388_608, waitMs: 0 });
    if (!snapshot.ok) {
      result.unfaithful += 1;
      failures.push({ cut, label, kind: "unfaithful", reason: snapshot.reason });
      continue;
    }
    const restored = await restore(snapshot.meta, snapshot.payload);
    const keepRows = snapshot.meta.scrollback_dropped_rows > 0 ? snapshot.meta.scrollback_rows + snapshot.meta.rows : undefined;
    const staticMismatches = compareStates(captureState(model.engineTerminal, probe), captureState(restored, probe), { keepRows });
    if (staticMismatches.length > 0) {
      result.static_failures += 1;
      failures.push({ cut, label, kind: "static", count: staticMismatches.length, first: staticMismatches.slice(0, 8) });
    }
    if (options.parityRestore) {
      // SC3: the headless restore must equal the real-client restore before a headless sweep counts.
      const other = await options.parityRestore(snapshot.meta, snapshot.payload);
      const parity = compareStates(captureState(restored, probe), captureState(other, probe));
      result.parity += 1;
      if (parity.length > 0) {
        result.parity_failures += 1;
        failures.push({ cut, label, kind: "parity", count: parity.length, first: parity.slice(0, 8) });
      }
      other.dispose?.();
    }
    if (continuationCuts.has(cut) && staticMismatches.length === 0) {
      result.continuation += 1;
      let at = cut;
      for (const point of checkpointList) {
        if (point < cut) continue;
        await feedRange(restored, events, at, point, clean);
        at = point;
        const keep = snapshot.meta.scrollback_dropped_rows > 0 ? Math.min(restored.buffer.normal.length, checkpoints.get(point).normal.length) : undefined;
        const mismatches = compareStates(checkpoints.get(point), captureState(restored, probe), { keepRows: keep, tailAfterRestore: true });
        if (mismatches.length > 0) {
          result.continuation_failures += 1;
          failures.push({ cut, label, kind: "continuation", checkpoint: point, count: mismatches.length, first: mismatches.slice(0, 8) });
          break;
        }
      }
    }
    restored.dispose?.();
  }
  model.close();
  reference.dispose?.();
  return result;
}

export function summarize(result) {
  const lines = [
    `${result.fixture}: ${result.cuts} cuts (${Object.entries(result.forced)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k} ${n}`)
      .join(", ")}), ${result.continuation} continuations; static failures ${result.static_failures}, continuation failures ${result.continuation_failures}, unfaithful ${result.unfaithful}, tracker ${result.tracker_failures ?? 0}${result.parity ? `, parity ${result.parity} checked / ${result.parity_failures} failed` : ""}`,
  ];
  for (const f of result.failures.slice(0, 5)) {
    lines.push(`  cut ${f.cut} [${f.label}] ${f.kind}${f.checkpoint !== undefined ? ` at checkpoint ${f.checkpoint}` : ""}${f.reason ? ` ${f.reason}` : ""}`);
    if (f.first) lines.push(formatMismatches(f.first, 4).replace(/^/gm, "  "));
    lines.push(`  reproduce: node conformance/terminal/sweep.mjs --fixture ${result.fixture} --cut ${f.cut}`);
  }
  return lines.join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const value = (flag) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const only = value("--fixture");
  const cut = value("--cut");
  const out = value("--out");
  const serializer = value("--serializer") ?? "extended";
  const quick = args.includes("--quick");
  const index = readIndex();
  const results = [];
  for (const entry of index.fixtures) {
    if (only && entry.file !== only) continue;
    if (!only && entry.kind === "generated") continue; // size-cap fixture has its own test
    const started = Date.now();
    const result = await sweepFixture(entry, { serializer, quick, ...(cut !== undefined ? { onlyCut: Number(cut) } : {}) });
    result.ms = Date.now() - started;
    results.push(result);
    console.log(summarize(result));
  }
  const totals = results.reduce(
    (t, r) => ({ cuts: t.cuts + r.cuts, continuation: t.continuation + r.continuation, failures: t.failures + r.static_failures + r.continuation_failures + r.unfaithful + r.parity_failures + (r.tracker_failures ?? 0) }),
    { cuts: 0, continuation: 0, failures: 0 },
  );
  console.log(`TOTAL: ${results.length} fixtures, ${totals.cuts} cuts, ${totals.continuation} continuations, ${totals.failures} failures (serializer ${serializer})`);
  if (out) {
    writeFileSync(out, `${JSON.stringify({ serializer, quick, seed: 20261110, engine: "@xterm/headless@6.0.0", totals, results, generated_at: new Date().toISOString() }, null, 2)}\n`);
  }
  process.exitCode = totals.failures === 0 ? 0 : 1;
}

// No top-level await: the job modules import this file, including the
// WKWebView harness bundle (tauri/vite.config.mjs).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 2;
  });
}
