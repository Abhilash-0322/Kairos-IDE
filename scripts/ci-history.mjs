// Shared across worktrees. A malformed row never hides other completed runs.
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export function readHistory(path, warn = console.warn) {
  let source;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return source.split("\n").flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      const row = JSON.parse(line);
      if (!/^[a-f0-9]{40}$/.test(row?.commit) || !["pass", "fail"].includes(row.result) ||
          typeof row.time !== "string" || !Number.isFinite(Date.parse(row.time)) || typeof row.log !== "string" || !row.log) {
        throw new Error("invalid history row");
      }
      return [row];
    } catch {
      warn(`ci:local: skipping corrupt history line ${index + 1} in ${path}`);
      return [];
    }
  });
}

export function previousRun(path, commit, warn) {
  return readHistory(path, warn).findLast((row) => row.commit === commit);
}

// The caller holds the shared machine lock until this append finishes.
export function appendHistory(path, row) {
  // Separate a truncated last row from the new one after an interrupted write.
  let separator = "";
  try {
    const source = readFileSync(path, "utf8");
    if (source && !source.endsWith("\n")) separator = "\n";
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  appendFileSync(path, `${separator}${JSON.stringify(row)}\n`);
}

// Publish first so a failed result write is recorded as FAIL in the one history
// row. If history then fails, replace the result with FAIL (or remove it if that
// correction also cannot be written). The caller retains the lock throughout.
export function recordRun({ historyPath, resultPath, row, result, passed, log = console.error }) {
  let recorded = false;
  if (result) {
    result.labels.result = passed ? "pass" : "fail";
    result.labels.historyRecorded = "true";
    try {
      writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
      recorded = true;
    } catch (error) {
      log(`could not record the result: ${error.message}`);
    }
  }
  let historyRecorded = false;
  try {
    appendHistory(historyPath, { ...row, result: passed && recorded ? "pass" : "fail" });
    historyRecorded = true;
  } catch (error) {
    log(`could not append shared history: ${error.message}`);
    if (recorded) {
      result.labels.result = "fail";
      result.labels.historyRecorded = "false";
      if (result.labels.failedStep === "none") result.labels.failedStep = "history";
      try {
        writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
      } catch (correctionError) {
        recorded = false;
        log(`could not mark result failed: ${correctionError.message}; removing its artifact`);
        rmSync(resultPath, { force: true });
      }
    }
  }
  return { recorded, historyRecorded, ok: passed && recorded && historyRecorded };
}
