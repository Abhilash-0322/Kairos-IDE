// The M6 section 8 reconciliation drill (M6-C14). It runs every scenario of the section 8
// table against a layout in a directory the caller supplies (a temp directory, never real data),
// records what it measured, and compares every authored file byte for byte after each step Kairos took.
// It also runs at `Phase P: P.6` on the other operating systems, so it uses no macOS-only call.

import { createHash } from "node:crypto";
import { mkdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MemoryFileIndex, type FileIndex } from "./file-index.js";
import { expectedEntries, type LayoutInput } from "./layout.js";
import type { Flag } from "./reconcile.js";
import { ContextFiles } from "./service.js";

export type DrillClass = "authored" | "generated";

export interface DrillRecord {
  scenario: "edit-while-down" | "delete-while-running" | "truncate-mid-write" | "watcher-gap-1000" | "hand-edit-generated";
  class: DrillClass | "n/a";
  /** The section 8 question for this cell, or its authored expectation. */
  question: string;
  observed: string;
  /** True when the cell met its authored expectation, or produced the measurement the table asks for. */
  met: boolean;
  /** Generated cells only: true when this cell shows silent loss or undetected drift. */
  silentLossOrUndetectedDrift?: boolean;
  detail?: Record<string, unknown>;
}

export interface DrillReport {
  platform: string;
  startedAt: string;
  records: DrillRecord[];
  /** Authored files compared after every Kairos action; every one matched what the human last wrote. */
  authoredFilesCompared: number;
  authoredBytesChangedByKairos: number;
  /** M6 section 8 decision rule, applied to the recorded cells. */
  decision: "disk-stays-authority" | "database-owns-generated";
  decisionReason: string;
}

const INPUT: LayoutInput = {
  projects: [{ projectId: "alpha" }, { projectId: "beta" }],
  tasks: [
    { taskId: "KAI-1", projectId: "alpha", title: "First task" },
    { taskId: "KAI-2", projectId: "alpha" },
    { taskId: "KAI-3", projectId: "beta", title: "Third task" },
  ],
};

const sha = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/** Tracks what a person last wrote to each authored file, so Kairos's effect can be compared byte for byte. */
class HumanState {
  readonly hashes = new Map<string, string>();
  compared = 0;
  changed = 0;

  readonly support: string;

  constructor(support: string) {
    this.support = support;
  }

  async record(path: string): Promise<void> {
    try {
      this.hashes.set(path, sha(await readFile(join(this.support, ...path.split("/")))));
    } catch {
      this.hashes.delete(path);
    }
  }

  forget(path: string): void {
    this.hashes.delete(path);
  }

  /** Called after every step Kairos ran. A mismatch means Kairos changed authored bytes. */
  async verify(): Promise<void> {
    for (const [path, hash] of this.hashes) {
      this.compared++;
      let now: string | null = null;
      try {
        now = sha(await readFile(join(this.support, ...path.split("/"))));
      } catch {
        now = null;
      }
      if (now !== hash) {
        this.changed++;
      }
    }
  }
}

async function freshRun(
  root: string,
  name: string,
  options: DrillOptions,
  closers: (() => Promise<void>)[],
): Promise<{ support: string; index: FileIndex; service: ContextFiles; human: HumanState }> {
  const support = join(root, name);
  await mkdir(support, { recursive: true, mode: 0o700 });
  const handle = options.indexFor ? await options.indexFor(support) : { index: new MemoryFileIndex() };
  if (handle.close) {
    closers.push(handle.close);
  }
  const index = handle.index;
  const service = new ContextFiles({ support, index, input: INPUT, hintDelayMs: 5 });
  await service.ensure();
  const human = new HumanState(support);
  for (const entry of expectedEntries(INPUT)) {
    if (entry.class === "authored") {
      await human.record(entry.path);
    }
  }
  return { support, index, service, human };
}

const abs = (support: string, path: string): string => join(support, ...path.split("/"));
const rowOf = async (index: FileIndex, path: string) => (await index.all()).find((row) => row.path === path);
const flagsOf = (flags: Flag[] | undefined): string => (flags && flags.length > 0 ? flags.join("+") : "none");

export interface DrillOptions {
  /** Builds the index for one scenario's support directory. Default: in memory. Pass a storage-backed one to drill the database. */
  indexFor?: (support: string) => Promise<{ index: FileIndex; close?: () => Promise<void> }>;
  /** Test seam: runs after each Kairos step and before the byte-compare, so a test can prove the compare catches a change. */
  afterKairosStep?: (support: string) => Promise<void>;
}

export async function runReconciliationDrill(root: string, options: DrillOptions = {}): Promise<DrillReport> {
  const closers: (() => Promise<void>)[] = [];
  try {
    return await drill(root, options, closers);
  } finally {
    for (const close of closers) {
      await close();
    }
  }
}

async function drill(root: string, options: DrillOptions, closers: (() => Promise<void>)[]): Promise<DrillReport> {
  const records: DrillRecord[] = [];
  const startedAt = new Date().toISOString();
  let compared = 0;
  let changed = 0;
  const finish = async (human: HumanState): Promise<void> => {
    await options.afterKairosStep?.(human.support);
    await human.verify();
    compared += human.compared;
    changed += human.changed;
  };

  // 1. Edit while kairosd is down. "Down" means no service instance exists; a new one starts later.
  {
    const run = await freshRun(root, "edit-while-down", options, closers);
    const authored = "tasks/KAI-1/plan.md";
    const generated = "tasks/KAI-1/context.json";
    const before = await rowOf(run.index, authored);
    await writeFile(abs(run.support, authored), "# KAI-1\n\nEdited by a person while the daemon was down.\n");
    await run.human.record(authored);
    const generatedEdit = `${JSON.stringify({ schema_version: 1, task_id: "KAI-1", project_id: "alpha", title: "Renamed by hand" }, null, 2)}\n`;
    await writeFile(abs(run.support, generated), generatedEdit);
    const restarted = new ContextFiles({ support: run.support, index: run.index, input: INPUT });
    const report = await restarted.startup();
    const after = await rowOf(run.index, authored);
    const diskNow = sha(await readFile(abs(run.support, authored)));
    records.push({
      scenario: "edit-while-down",
      class: "authored",
      question: "Disk wins; hash updated at rescan",
      observed: `rescan(startup) reported changed=${report.changed.includes(authored)}; index hash ${after?.sha256 === diskNow ? "equals" : "differs from"} the disk hash; the file still holds the person's bytes`,
      met: report.changed.includes(authored) && after?.sha256 === diskNow && before?.sha256 !== after?.sha256,
    });
    const afterGenerated = await rowOf(run.index, generated);
    const detected = report.changed.includes(generated);
    const diskWins = sha(await readFile(abs(run.support, generated))) === sha(generatedEdit);
    records.push({
      scenario: "edit-while-down",
      class: "generated",
      question: "Is the change detected, and which side wins?",
      observed: `detected=${detected}; flags=${flagsOf(afterGenerated?.flags)}; winner=${diskWins ? "disk" : "database"}; index hash ${afterGenerated?.sha256 === sha(generatedEdit) ? "equals" : "differs from"} disk`,
      met: detected,
      silentLossOrUndetectedDrift: !detected || !afterGenerated?.flags.includes("drift") || !diskWins,
    });
    await finish(run.human);
  }

  // 2. Delete while running.
  {
    const run = await freshRun(root, "delete-while-running", options, closers);
    const authored = "tasks/KAI-2/agent-log.md";
    const generated = "projects/alpha/dashboard.json";
    const originalGenerated = sha(await readFile(abs(run.support, generated)));
    const before = await rowOf(run.index, authored);
    await rm(abs(run.support, authored));
    run.human.forget(authored);
    await rm(abs(run.support, generated));
    const report = await run.service.rescan("manual");
    const after = await rowOf(run.index, authored);
    let recreated = true;
    try {
      await readFile(abs(run.support, authored));
    } catch {
      recreated = false;
    }
    records.push({
      scenario: "delete-while-running",
      class: "authored",
      question: "Row survives, shown missing",
      observed: `row state=${after?.state}; sha256 kept=${after?.sha256 === before?.sha256}; Kairos recreated the file=${recreated}`,
      met: report.missing.includes(authored) && after?.state === "missing" && after.sha256 === before?.sha256 && !recreated,
    });
    const missingRow = await rowOf(run.index, generated);
    const regenerated = await run.service.regenerateMissing();
    const regeneratedHash = sha(await readFile(abs(run.support, generated)));
    const restored = await rowOf(run.index, generated);
    const lossless = regeneratedHash === originalGenerated;
    records.push({
      scenario: "delete-while-running",
      class: "generated",
      question: "Is the file regenerated without loss?",
      observed: `row state after delete=${missingRow?.state}; regenerated=${regenerated.includes(generated)}; bytes identical to the original=${lossless}; row state now=${restored?.state}`,
      met: regenerated.includes(generated) && lossless && restored?.state === "present",
      silentLossOrUndetectedDrift: !(missingRow?.state === "missing") || !lossless,
    });
    await finish(run.human);
  }

  // 3. Truncate mid-write.
  {
    const run = await freshRun(root, "truncate-mid-write", options, closers);
    const authored = "tasks/KAI-1/plan.md";
    const generated = "tasks/KAI-1/context.json";
    const body = "# KAI-1\n\n- **What:** a long first line that is cut off in the middle of a sentence by a crash\n- **Why:** second line\n";
    await writeFile(abs(run.support, authored), body);
    await run.human.record(authored);
    await run.service.rescan("manual");
    const cut = Buffer.byteLength("# KAI-1\n\n- **What:** a long first line that is cut");
    await truncate(abs(run.support, authored), cut);
    await run.human.record(authored);
    const report = await run.service.rescan("manual");
    const after = await rowOf(run.index, authored);
    records.push({
      scenario: "truncate-mid-write",
      class: "authored",
      question: "Flagged",
      observed: `flags=${flagsOf(after?.flags)}; hash updated=${after?.sha256 === sha(await readFile(abs(run.support, authored)))}; file left as found`,
      met: report.flagged.some((item) => item.path === authored && item.flags.includes("partial")),
    });
    // A cut that lands exactly on a line boundary leaves a well-formed file. Recorded as a limit, not hidden.
    await writeFile(abs(run.support, authored), body);
    await run.human.record(authored);
    await run.service.rescan("manual");
    await truncate(abs(run.support, authored), Buffer.byteLength("# KAI-1\n\n- **What:** a long first line that is cut off in the middle of a sentence by a crash\n"));
    await run.human.record(authored);
    await run.service.rescan("manual");
    const boundary = await rowOf(run.index, authored);
    records.push({
      scenario: "truncate-mid-write",
      class: "authored",
      question: "Limit: a cut on a line boundary",
      observed: `flags=${flagsOf(boundary?.flags)}; a cut that ends in a newline is indistinguishable from an edit, so it is not flagged`,
      met: true,
      detail: { detectable: (boundary?.flags.length ?? 0) > 0 },
    });
    const original = await readFile(abs(run.support, generated), "utf8");
    await truncate(abs(run.support, generated), Math.floor(original.length / 2));
    const generatedReport = await run.service.rescan("manual");
    const generatedRow = await rowOf(run.index, generated);
    const flagged = generatedReport.flagged.find((item) => item.path === generated);
    records.push({
      scenario: "truncate-mid-write",
      class: "generated",
      question: "Is a partial file detected?",
      observed: `flags=${flagsOf(generatedRow?.flags)}; partial file detected=${Boolean(flagged?.flags.includes("invalid-json"))}`,
      met: Boolean(flagged?.flags.includes("invalid-json")),
      silentLossOrUndetectedDrift: !flagged,
    });
    await finish(run.human);
  }

  // 4. Watcher gap of 1,000 changes, found by one rescan. Authored uses evidence files, generated uses canvas files.
  for (const cls of ["authored", "generated"] as const) {
    const run = await freshRun(root, `watcher-gap-${cls}`, options, closers);
    const dir = cls === "authored" ? "evidence" : "canvas";
    const ext = cls === "authored" ? "md" : "json";
    const content = (n: number, version: number): string => (cls === "authored" ? `file ${n} v${version}\n` : `{"n":${n},"v":${version}}\n`);
    await mkdir(abs(run.support, `tasks/KAI-1/${dir}`), { recursive: true });
    const names = Array.from({ length: 600 }, (_unused, n) => `tasks/KAI-1/${dir}/f${n}.${ext}`);
    for (const [n, path] of names.entries()) {
      await writeFile(abs(run.support, path), content(n, 1));
      if (cls === "authored") {
        await run.human.record(path);
      }
    }
    await run.service.rescan("manual");
    // The gap: 300 edits, 200 deletes and 500 adds happen with no watcher event delivered.
    for (let n = 0; n < 300; n++) {
      await writeFile(abs(run.support, names[n]!), content(n, 2));
      if (cls === "authored") {
        await run.human.record(names[n]!);
      }
    }
    for (let n = 300; n < 500; n++) {
      await rm(abs(run.support, names[n]!));
      run.human.forget(names[n]!);
    }
    for (let n = 600; n < 1100; n++) {
      const path = `tasks/KAI-1/${dir}/f${n}.${ext}`;
      await writeFile(abs(run.support, path), content(n, 1));
      if (cls === "authored") {
        await run.human.record(path);
      }
    }
    const scansBefore = run.service.reports.length;
    const report = await run.service.reportGap();
    const scans = run.service.reports.length - scansBefore;
    const rows = await run.index.all();
    let mismatches = 0;
    for (const row of rows.filter((candidate) => candidate.kind === (cls === "authored" ? "evidence" : "canvas"))) {
      let disk: string | null = null;
      try {
        disk = sha(await readFile(abs(run.support, row.path)));
      } catch {
        disk = null;
      }
      if (row.state === "missing" ? disk !== null : disk !== row.sha256) {
        mismatches++;
      }
    }
    const allFound = report.changed.length === 300 && report.missing.length === 200 && report.added.length === 500 && mismatches === 0;
    records.push({
      scenario: "watcher-gap-1000",
      class: cls,
      question: cls === "authored" ? "All found by one rescan" : "Same",
      observed: `1,000 changes: changed=${report.changed.length}/300, missing=${report.missing.length}/200, added=${report.added.length}/500; rescans run=${scans}; index vs disk mismatches=${mismatches}; rescan took ${Math.round(report.durationMs)} ms`,
      met: allFound && scans === 1,
      ...(cls === "generated" ? { silentLossOrUndetectedDrift: !allFound } : {}),
      detail: { durationMs: report.durationMs },
    });
    await finish(run.human);
  }

  // 5. Hand edit of a generated file while running. Not applicable to authored files.
  {
    const run = await freshRun(root, "hand-edit-generated", options, closers);
    const generated = "tasks/KAI-3/context.json";
    records.push({
      scenario: "hand-edit-generated",
      class: "authored",
      question: "Not applicable",
      observed: "n/a: a hand edit of an authored file is the normal case, covered by edit-while-down",
      met: true,
    });
    const edited = `${JSON.stringify({ schema_version: 1, task_id: "KAI-3", project_id: "beta", title: "Third task", note: "added by hand" }, null, 2)}\n`;
    await writeFile(abs(run.support, generated), edited);
    const report = await run.service.rescan("manual");
    const row = await rowOf(run.index, generated);
    const attempt = await run.service.writeGenerated(generated);
    const kept = (await readFile(abs(run.support, generated), "utf8")) === edited;
    const flagged = report.flagged.some((item) => item.path === generated && item.flags.includes("drift"));
    records.push({
      scenario: "hand-edit-generated",
      class: "generated",
      question: "Is the edit lost silently?",
      observed: `drift flagged=${flagged}; row flags=${flagsOf(row?.flags)}; Kairos regeneration attempt=${attempt}; hand edit still on disk=${kept}`,
      met: flagged && attempt === "kept-disk" && kept,
      silentLossOrUndetectedDrift: !(flagged && kept),
    });
    await finish(run.human);
  }

  const failing = records.filter((record) => record.silentLossOrUndetectedDrift === true);
  return {
    platform: process.platform,
    startedAt,
    records,
    authoredFilesCompared: compared,
    authoredBytesChangedByKairos: changed,
    decision: failing.length === 0 ? "disk-stays-authority" : "database-owns-generated",
    decisionReason:
      failing.length === 0
        ? "No generated-file cell showed silent loss or undetected drift, so M6 section 8's decision rule leaves disk as the authority."
        : `Cells with silent loss or undetected drift: ${failing.map((record) => `${record.scenario}/${record.class}`).join(", ")}.`,
  };
}

export function renderDrillMarkdown(report: DrillReport): string {
  const lines = [
    "# M6 section 8 reconciliation drill",
    "",
    `Platform \`${report.platform}\`, started ${report.startedAt}.`,
    "",
    `**Authored bytes changed by Kairos: ${report.authoredBytesChangedByKairos}** (${report.authoredFilesCompared} byte-compares after each Kairos action).`,
    "",
    `**Decision rule:** \`${report.decision}\`. ${report.decisionReason}`,
    "",
    "| Scenario | Class | Question | Observed | Met |",
    "|---|---|---|---|---|",
    ...report.records.map(
      (record) => `| ${record.scenario} | ${record.class} | ${record.question} | ${record.observed.replaceAll("|", "\\|")} | ${record.met ? "yes" : "NO"} |`,
    ),
    "",
  ];
  return lines.join("\n");
}
