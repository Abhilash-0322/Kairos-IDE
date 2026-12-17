// Disk-wins reconciliation (M6 section 8). A pure function from the previous index rows and a
// fresh scan to the rows to store. It reads no file and writes none: the index follows the disk,
// never the other way round.

import type { FileClass, FileKind, FileScope } from "./layout.js";
import type { Observation, ScanResult } from "./scan.js";

/**
 * `partial`: the file looks cut short (it shrank and ends mid-line, or ends inside a UTF-8 sequence).
 * `invalid-json`: a `.json` file that does not parse.
 * `drift`: a generated file whose hash is not the hash Kairos last wrote.
 */
export type Flag = "partial" | "invalid-json" | "drift";

export interface IndexRow {
  path: string;
  scope: FileScope;
  ownerId: string | null;
  kind: FileKind;
  class: FileClass;
  state: "present" | "missing";
  /** Last observed on disk. Kept while the file is missing. */
  sha256: string | null;
  bytes: number | null;
  /** Generated files only: the hash Kairos last wrote. */
  writtenSha256: string | null;
  flags: Flag[];
  firstSeenAt: number;
  lastSeenAt: number;
  changedAt: number;
}

export interface RescanReport {
  reason: string;
  startedAt: number;
  durationMs: number;
  total: number;
  added: string[];
  changed: string[];
  missing: string[];
  restored: string[];
  unchanged: number;
  flagged: { path: string; flags: Flag[] }[];
  skipped: string[];
}

export interface ReconcileOutput {
  upsert: IndexRow[];
  report: Omit<RescanReport, "reason" | "startedAt" | "durationMs">;
}

function flagsFor(observation: Observation, previous: IndexRow | undefined, expectedWritten: string | null): Flag[] {
  const flags: Flag[] = [];
  const shrank = previous?.bytes != null && observation.bytes < previous.bytes && observation.sha256 !== previous.sha256;
  // `partial` is judged against the previous observation, so a file left as found keeps its flag.
  // The next edit changes the hash and re-judges it.
  const keptPartial = previous !== undefined && previous.sha256 === observation.sha256 && previous.flags.includes("partial");
  if (keptPartial || observation.truncatedUtf8 || (shrank && !observation.endsWithNewline && observation.jsonParses === null)) {
    flags.push("partial");
  }
  if (observation.jsonParses === false) {
    flags.push("invalid-json");
  }
  if (observation.entry.class === "generated" && expectedWritten !== null && observation.sha256 !== expectedWritten) {
    flags.push("drift");
  }
  return flags;
}

/**
 * `written` holds the hash Kairos wrote for generated files this run, and `expected` the hash a
 * pure renderer gives when the index has no written hash. Both only matter for drift.
 */
export function reconcile(
  previous: readonly IndexRow[],
  scan: ScanResult,
  now: number,
  written: ReadonlyMap<string, string> = new Map(),
  expected: ReadonlyMap<string, string> = new Map(),
): ReconcileOutput {
  const before = new Map(previous.map((row) => [row.path, row]));
  const upsert: IndexRow[] = [];
  const report: ReconcileOutput["report"] = {
    total: 0,
    added: [],
    changed: [],
    missing: [],
    restored: [],
    unchanged: 0,
    flagged: [],
    skipped: scan.skipped,
  };

  for (const [path, observation] of scan.observations) {
    const prior = before.get(path);
    const entry = observation.entry;
    const writtenSha =
      entry.class === "generated" ? (written.get(path) ?? prior?.writtenSha256 ?? expected.get(path) ?? null) : null;
    const flags = flagsFor(observation, prior, writtenSha);
    const row: IndexRow = {
      path,
      scope: entry.scope,
      ownerId: entry.ownerId,
      kind: entry.kind,
      class: entry.class,
      state: "present",
      sha256: observation.sha256,
      bytes: observation.bytes,
      writtenSha256: writtenSha,
      flags,
      firstSeenAt: prior?.firstSeenAt ?? now,
      lastSeenAt: now,
      changedAt: now,
    };
    if (!prior) {
      report.added.push(path);
    } else if (prior.state === "missing") {
      report.restored.push(path);
    } else if (prior.sha256 !== observation.sha256) {
      report.changed.push(path);
    } else {
      report.unchanged++;
      row.changedAt = prior.changedAt;
    }
    const same =
      prior !== undefined &&
      prior.state === "present" &&
      prior.sha256 === row.sha256 &&
      prior.writtenSha256 === row.writtenSha256 &&
      prior.flags.join() === row.flags.join();
    if (!same) {
      upsert.push(row);
    }
    if (flags.length > 0) {
      report.flagged.push({ path, flags });
    }
    report.total++;
  }

  for (const prior of previous) {
    if (scan.observations.has(prior.path)) {
      continue;
    }
    if (prior.state === "present") {
      report.missing.push(prior.path);
      upsert.push({ ...prior, state: "missing", lastSeenAt: now, changedAt: now });
    }
    report.total++;
  }
  return { upsert, report };
}
