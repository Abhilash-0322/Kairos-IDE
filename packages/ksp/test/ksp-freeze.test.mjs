// KSP v1 freeze check (outline 2.3, KAI-059). The real check compares schema/ksp/v1 with the frozen
// copy once it exists. The synthetic cases change a copy of today's registry one rule at a time and
// assert the check allows what a v1 minor may do and refuses what needs a v2 (M4 section 5.3).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURRENT_DIR, FREEZE_LINE, FROZEN_DIR, freeze, freezeProblems, loadRegistry } from "../scripts/freeze.mjs";

const base = loadRegistry(CURRENT_DIR);
const clone = () => structuredClone(base);
const row = (reg, type) => reg.messages.messages.find((r) => r.type === type && (r.variant ?? null) === null);
const defs = (reg, file) => reg.schemas[`${file}.schema.json`].$defs;
/** A current registry at protocol minor 1 whose CHANGELOG has the freeze line and `lines` after it. */
const minor1 = (lines = []) => {
  const reg = clone();
  reg.messages.protocol.minor = 1;
  reg.changelog = `${base.changelog}\n| 2026-12-03 | ${FREEZE_LINE} | | 2.7 |\n${lines.map((l) => `| | ${l} | | |`).join("\n")}\n`;
  return reg;
};
const refuses = (problems, pattern) => assert.ok(problems.some((p) => pattern.test(p)), `expected a problem matching ${pattern}; got ${JSON.stringify(problems)}`);

test("the registry against itself has no problems, and the real frozen copy (once it exists) allows today's registry", () => {
  assert.deepEqual(freezeProblems(base, base), []);
  if (!existsSync(FROZEN_DIR)) return; // Before the freeze commit there is nothing to compare.
  assert.deepEqual(freezeProblems(loadRegistry(FROZEN_DIR), base), []);
});

test("Development rows are provisional (option A) and no other row is", () => {
  const provisional = base.messages.messages.filter((r) => typeof r.provisional === "string").map((r) => r.group);
  assert.equal(provisional.length, 13);
  assert.deepEqual([...new Set(provisional)], ["Development"]);
  assert.equal(base.messages.messages.filter((r) => r.group === "Development" && typeof r.provisional !== "string").length, 0);
});

test("allowed in a minor: optional request fields, response fields, enum values and roles with since 1.N; looser request bounds", () => {
  const next = minor1();
  defs(next, "state")["task.update.request"].properties.colour = { type: "string", $comment: "since 1.1" };
  defs(next, "identity").TaskView.properties.colour = { type: "string", $comment: "since 1.1" };
  defs(next, "identity").TaskView.required = [...(defs(next, "identity").TaskView.required ?? []), "colour"];
  const priority = defs(next, "setup").SetupTaskPriority;
  priority.enum = [...priority.enum, "someday"];
  priority.$comment = "since 1.1: someday";
  defs(next, "state")["task.update.request"].properties.expected_revision.minimum = -1;
  row(next, "task.update").roles.push("hook");
  assert.deepEqual(freezeProblems(base, next), []);
});

test("refused: a new request field without since 1.N, or a required one", () => {
  const next = minor1();
  defs(next, "state")["task.update.request"].properties.colour = { type: "string" };
  refuses(freezeProblems(base, next), /new field colour needs "\$comment": "since 1\.N"/);
  defs(next, "state")["task.update.request"].properties.colour.$comment = "since 1.1";
  defs(next, "state")["task.update.request"].required.push("colour");
  refuses(freezeProblems(base, next), /request field colour became required/);
  defs(next, "state")["task.update.request"].properties.colour.$comment = "since 1.2";
  refuses(freezeProblems(base, next), /needs "\$comment": "since 1\.N" with N in 1\.\.1/);
});

test("refused: removing or retyping a field, removing an enum value, narrowing a request bound", () => {
  const removed = minor1();
  delete defs(removed, "identity").TaskView.properties.title;
  refuses(freezeProblems(base, removed), /field title was removed/);
  const retyped = minor1();
  defs(retyped, "identity").TaskView.properties.title = { type: "integer" };
  refuses(freezeProblems(base, retyped), /type changed from "string" to "integer"/);
  const narrowed = minor1();
  defs(narrowed, "setup").SetupTaskPriority.enum = ["critical", "high", "medium"];
  refuses(freezeProblems(base, narrowed), /enum value "low" was removed/);
  const bound = minor1();
  defs(bound, "setup").SetupText.maxLength = 100;
  refuses(freezeProblems(base, bound), /maxLength changed from 200 to 100/);
  const optional = minor1();
  const view = defs(optional, "identity").TaskView;
  view.required = view.required.filter((name) => name !== "title");
  refuses(freezeProblems(base, optional), /response field title is no longer required/);
});

test("rows: a frozen row is never removed, reclassed, narrowed or made provisional; a new row needs since_minor and a CHANGELOG line", () => {
  const gone = minor1();
  gone.messages.messages = gone.messages.messages.filter((r) => r.type !== "task.get");
  refuses(freezeProblems(base, gone), /task\.get: a frozen row was removed/);
  const reclassed = minor1();
  row(reclassed, "task.get").class = "Mutation";
  refuses(freezeProblems(base, reclassed), /task\.get: class changed/);
  const narrowed = minor1();
  row(narrowed, "task.get").roles = ["desktop", "cli"];
  refuses(freezeProblems(base, narrowed), /task\.get: roles lost hook/);
  const marked = minor1();
  row(marked, "task.get").provisional = "until later";
  refuses(freezeProblems(base, marked), /cannot become provisional/);

  const added = { ...row(base, "task.get"), type: "task.colour", core: false, since_minor: 1 };
  const unlogged = minor1();
  unlogged.messages.messages.push(added);
  refuses(freezeProblems(base, unlogged), /task\.colour: a new row; name it/);
  const logged = minor1(["`task.colour` registered"]);
  logged.messages.messages.push(added);
  assert.deepEqual(freezeProblems(base, logged), []);
  const early = minor1(["`task.colour` registered"]);
  early.messages.messages.push({ ...added, since_minor: 0 });
  refuses(freezeProblems(base, early), /needs since_minor 1\.\.1/);
});

test("provisional rows may change or go, with a CHANGELOG line", () => {
  const changed = minor1();
  defs(changed, "development")["development.get.request"].properties = { ...defs(changed, "development")["development.get.request"].properties, extra: { type: "string" } };
  defs(changed, "development")["development.get.request"].required = [...(defs(changed, "development")["development.get.request"].required ?? []), "extra"];
  refuses(freezeProblems(base, changed), /development\.get: a provisional row changed/);
  changed.changelog += "| | `development.get` takes `extra` | | |\n";
  assert.deepEqual(freezeProblems(base, changed), []);
  const gone = minor1(["`development.map` removed"]);
  gone.messages.messages = gone.messages.messages.filter((r) => r.type !== "development.map");
  assert.deepEqual(freezeProblems(base, gone), []);
});

test("freeze() copies the registry once and records its source commit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ksp-freeze-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "v1.0");
  assert.throws(() => freeze({ from: "abc", target }), /full commit/);
  freeze({ from: "a".repeat(40), date: "2026-12-03", target });
  assert.deepEqual(JSON.parse(readFileSync(join(target, "FROZEN.json"), "utf8")).from, "a".repeat(40));
  assert.deepEqual(freezeProblems(loadRegistry(target), base), []);
  assert.throws(() => freeze({ from: "a".repeat(40), target }), /frozen once/);
});
