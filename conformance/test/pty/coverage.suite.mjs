// CV: the trace table in GATES.md is complete and every named test exists (KAI-006 SC2, M2-C1).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO } from "../../pty/lib/harness.mjs";

const gates = readFileSync(join(REPO, "conformance/pty/GATES.md"), "utf8");
const m2 = readFileSync(join(REPO, "docs/modules/m2-pty-host.md"), "utf8");

function section(text, start, end) {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `missing section ${start}`);
  const to = end === null ? text.length : text.indexOf(end, from + start.length);
  return text.slice(from, to < 0 ? text.length : to);
}

function firstColumn(table) {
  return table.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("|---")).slice(1).map((line) => line.split("|")[1].trim());
}

function definedIds() {
  const ids = new Set();
  const files = [
    ...readdirSync(join(REPO, "conformance/test/pty")).map((name) => join(REPO, "conformance/test/pty", name)),
    ...readdirSync(join(REPO, "conformance/pty/stress")).map((name) => join(REPO, "conformance/pty/stress", name)),
  ].filter((file) => file.endsWith(".mjs"));
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/(?:test|t\.test)\(\s*[`"']((?:[A-Z]{2,3})-\d{2})\b/g)) {
      ids.add(match[1]);
    }
    for (const match of source.matchAll(/\["(SPX-\d{2})"/g)) {
      ids.add(match[1]);
    }
    for (const match of source.matchAll(/t\.test\("(SPX-\d{2})/g)) {
      ids.add(match[1]);
    }
    for (const match of source.matchAll(/^\/\/ ID: (STR-[A-Z0-9]+)/gm)) {
      ids.add(match[1]);
    }
  }
  return ids;
}

test("CV-01 [KAI-006 SC2, M2-C1] every M2 section 7 message and section 12 error has a trace row, and every traced test exists", () => {
  const messages = firstColumn(section(m2, "### 7.1 Message index", "### 7.2")).flatMap((cell) => cell.split(" / ")).map((cell) => cell.replace(/`/g, "").trim());
  const errors = firstColumn(section(m2, "## 12. Errors", "Except for")).map((cell) => cell.replace(/`/g, ""));
  const traceMessages = firstColumn(section(gates, "### 8.1 Messages", "### 8.2")).flatMap((cell) => cell.split(" / ")).map((cell) => cell.replace(/`/g, "").trim());
  const traceErrors = firstColumn(section(gates, "### 8.2 Errors", "### 8.3")).map((cell) => cell.replace(/`/g, ""));
  assert.ok(messages.length >= 25 && errors.length >= 23, "parsed the M2 tables");
  assert.deepEqual(messages.filter((m) => !traceMessages.includes(m)), [], "M2 §7.1 messages missing from GATES.md §8.1");
  assert.deepEqual(errors.filter((e) => !traceErrors.includes(e)), [], "M2 §12 errors missing from GATES.md §8.2");

  const trace = section(gates, "## 8. Trace table", "## 9.");
  const referenced = new Set();
  for (const match of trace.matchAll(/\b((?:[A-Z]{2,3})-\d{2}|SPX-\d{2}|STR-[A-Z0-9]+)\b/g)) {
    referenced.add(match[1]);
  }
  for (const range of trace.matchAll(/\b([A-Z]{2,3})-(\d{2}) to \1-(\d{2})\b/g)) {
    for (let n = Number(range[2]); n <= Number(range[3]); n += 1) {
      referenced.add(`${range[1]}-${String(n).padStart(2, "0")}`);
    }
  }
  for (const id of firstColumn(section(gates, "## 7. Spawn fixture list", "**Child-runtime"))) {
    referenced.add(id);
  }
  const defined = definedIds();
  const missing = [...referenced].filter((id) => !defined.has(id) && !/^M2-C/.test(id)).sort();
  assert.deepEqual(missing, [], "tests named in GATES.md that do not exist");
});
