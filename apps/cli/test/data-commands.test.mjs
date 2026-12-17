// `kairos data place`, `kairos data ensure` and `kairos context read` (M6
// section 7; M4 Context rows): argument rules, receipt output, exit codes, and
// the agent-shell path where KAIROS_REPORT_TOKEN authenticates role `hook` and
// --target defaults to the agent's own task or project. The scripted kairosd
// stands in for placement; the real pipeline runs in the QA script
// (scripts/qa/scoped-data-e2e.mjs) against a throwaway kairosd.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, Journal, USAGE, contextText, placementLines, reportAuth, resolveEndpoint, run, scopeOf, targetFor } from "@kairos/cli";
import { cli, startFake } from "./fake-kairosd.mjs";

const identity = {
  task_id: "0190a8f2-aaaa-7aaa-8aaa-aaaaaaaaaaaa",
  project_id: "0190a8f2-bbbb-7bbb-8bbb-bbbbbbbbbbbb",
  agent_id: "0190a8f2-cccc-7ccc-8ccc-cccccccccccc",
  session_id: "0190a8f2-dddd-7ddd-8ddd-dddddddddddd",
  key: "KAI-7",
};
const REPORT = "f".repeat(64);
const start = (t) => startFake(t, { servesReceipts: true, context: { identity, reportToken: REPORT } });
const place = (fake, extra, env = {}) => cli(run, ["data", "place", "--support", fake.support, ...extra], { env });

test("usage lists the three Context commands", () => {
  assert.match(USAGE, /kairos data place --scope user\|project\|task \[--target <id>\] --text <fact>/);
  assert.match(USAGE, /kairos data ensure/);
  assert.match(USAGE, /kairos context read --scope user\|project\|task \[--target <id>\]/);
});

test("scope and target rules: user is literal, project and task need a target or an agent identity", () => {
  assert.equal(scopeOf("task"), "task");
  assert.throws(() => scopeOf(undefined), /--scope is required/);
  assert.throws(() => scopeOf("galaxy"), /--scope must be user, project, or task, got "galaxy"/);
  assert.equal(targetFor("user", undefined, null), "user");
  assert.equal(targetFor("user", "user", null), "user");
  assert.throws(() => targetFor("user", "someone", null), /takes no --target other than "user"/);
  assert.equal(targetFor("project", "p1", null), "p1");
  assert.throws(() => targetFor("task", undefined, null), /needs --target <task key> outside an agent's tool shell/);
  assert.throws(() => targetFor("project", "  ", null), /--target must not be empty/);
  assert.equal(targetFor("project", undefined, identity), identity.project_id);
  assert.equal(targetFor("task", undefined, identity), "KAI-7");
  assert.equal(targetFor("task", "KAI-9", identity), "KAI-9", "an explicit target wins in an agent's shell");
  assert.deepEqual(reportAuth({ KAIROS_REPORT_TOKEN: REPORT }), { role: "hook", token: REPORT });
  assert.equal(reportAuth({ KAIROS_REPORT_TOKEN: "" }), null);
  assert.equal(reportAuth({}), null);
});

test("receipt and context renderers show outcome, code, path, added, and facts", () => {
  const lines = placementLines({ outcome: "rejected", code: "R_TOO_LONG", scope: "task", target_id: "KAI-7", path: "tasks/KAI-7/data.md", added: false, file_bytes: null, limit_bytes: null, reason: "201 characters", stage: "validate", receipt_id: "r1" });
  assert.deepEqual(lines, [
    "outcome     rejected",
    "code        R_TOO_LONG",
    "scope       task",
    "target      KAI-7",
    "path        tasks/KAI-7/data.md",
    "added       false",
    "reason      201 characters",
    "stage       validate",
    "receipt_id  r1",
  ]);
  assert.match(placementLines({ outcome: "placed", code: null, added: true, file_bytes: 9, limit_bytes: 2000 }).join("\n"), /code {8}none[\s\S]*bytes {7}9 of 2000/);
  const text = contextText("user", "user", { path: "user/data.md", lines: ["# notes", "- a fact", ""], sha256: "ab", bytes: 18, limit_bytes: 2000 });
  assert.equal(text, "context.read user user\n  path        user/data.md\n  bytes       18 of 2000\n  sha256      ab\n  facts       1 (of 3 lines)\n---\n# notes\n- a fact\n\n");
});

test("KAI-240: context read prints kairosd's sentence on a full file, and nothing extra otherwise", () => {
  const body = { path: "projects/p/data.md", lines: ["- a fact"], sha256: "ab", bytes: 2982, limit_bytes: 3000 };
  const text = "This project's data file is full: 2,982 of 3,000 bytes used. Kairos refused 132 new entries since 2026-12-02.";
  const full = contextText("project", "p", { ...body, full: { refused: 132, since: "2026-12-02T17:15:47.017Z", last_at: "2026-12-16T23:55:27.324Z", text } });
  assert.match(full, /\n  bytes       2982 of 3000\n/);
  assert.ok(full.includes(`\n  full        ${text}\n---\n- a fact\n`));
  assert.doesNotMatch(contextText("project", "p", body), /full/);
});

test("usage errors exit 2 and send nothing", async (t) => {
  const fake = await start(t);
  const cases = [
    [["--text", "x"], /--scope is required/],
    [["--scope", "galaxy", "--text", "x"], /--scope must be user, project, or task/],
    [["--scope", "user"], /--text is required/],
    [["--scope", "task", "--text", "x"], /needs --target <task key>/],
    [["--scope", "user", "--target", "bob", "--text", "x"], /takes no --target other than "user"/],
    [["--scope", "user", "--text", "x", "extra"], /quote the fact as one --text value/],
    [["--scope", "user", "--text", "x", "--command-id", "nope"], /--command-id must be a lowercase UUIDv7/],
  ];
  for (const [argv, message] of cases) {
    const r = await place(fake, argv);
    assert.equal(r.code, EXIT.usage, `${argv.join(" ")}: ${r.err}`);
    assert.match(r.err, message);
  }
  for (const argv of [["data"], ["data", "wipe"], ["context"], ["context", "write"], ["context", "read", "--support", fake.support, "--scope", "task"], ["data", "ensure", "--support", fake.support, "now"]]) {
    const r = await cli(run, argv);
    assert.equal(r.code, EXIT.usage, `${argv.join(" ")}: ${r.err}`);
  }
  assert.deepEqual(fake.contextRequests, []);
});

test("data place prints the placement receipt, then the command receipt; duplicates exit 0, rejections exit 1", async (t) => {
  const fake = await start(t);
  const placed = await place(fake, ["--scope", "task", "--target", "KAI-7", "--text", "  QA runs on a temp root.  "]);
  assert.equal(placed.code, EXIT.ok, placed.err);
  assert.match(placed.out, /^data\.place placed\n {2}outcome {5}placed\n {2}code {8}none\n {2}scope {7}task\n {2}target {6}KAI-7\n {2}path {8}tasks\/KAI-7\/data\.md\n {2}added {7}true\n/);
  assert.match(placed.out, /receipt\n {2}command_id {2}[0-9a-f-]{36}\n {2}type {8}data\.place/);
  assert.match(placed.out, /replayed {4}no: this send ran the command/);
  assert.deepEqual(fake.facts.get("task/KAI-7"), ["- QA runs on a temp root."]);
  assert.equal(fake.contextRequests[0].role, "cli");
  assert.deepEqual(Object.keys(fake.contextRequests[0].body).sort(), ["command_id", "scope", "target_id", "text"]);
  assert.equal(fake.contextRequests[0].body.text, "  QA runs on a temp root.  ", "the CLI sends the text as typed; kairosd trims it");

  const duplicate = await place(fake, ["--scope", "task", "--target", "KAI-7", "--text", "QA runs on a temp root."]);
  assert.equal(duplicate.code, EXIT.ok, duplicate.err);
  assert.match(duplicate.out, /outcome {5}duplicate\n {2}code {8}R_DUPLICATE[\s\S]*added {7}false/);

  const empty = await place(fake, ["--scope", "user", "--text", "   "]);
  assert.equal(empty.code, EXIT.failed);
  assert.match(empty.out, /^data\.place rejected\n[\s\S]*code {8}R_EMPTY[\s\S]*stage {7}validate/);

  const stranger = await place(fake, ["--scope", "project", "--target", "0190a8f2-eeee-7eee-8eee-eeeeeeeeeeee", "--text", "x", "--json"]);
  assert.equal(stranger.code, EXIT.failed);
  const json = stranger.json();
  assert.equal(json.status, "done");
  assert.equal(json.response.body.code, "R_UNKNOWN_TARGET");
  assert.equal(json.receipt.type, "data.place");
});

test("an agent's tool shell connects with its report token and defaults --target to its own task and project", async (t) => {
  const fake = await start(t);
  rmSync(join(fake.support, "run", "ksp.token")); // The agent never reads ksp.token.
  const env = { KAIROS_REPORT_TOKEN: REPORT };
  const task = await place(fake, ["--scope", "task", "--text", "Agent shells place their own facts."], env);
  assert.equal(task.code, EXIT.ok, task.err);
  assert.match(task.out, /target {6}KAI-7\n {2}path {8}tasks\/KAI-7\/data\.md/);
  const project = await place(fake, ["--scope", "project", "--text", "Projects get facts too."], env);
  assert.equal(project.code, EXIT.ok, project.err);
  assert.match(project.out, new RegExp(`target {6}${identity.project_id}`));
  const read = await cli(run, ["context", "read", "--support", fake.support, "--scope", "task"], { env });
  assert.equal(read.code, EXIT.ok, read.err);
  assert.match(read.out, /context\.read task KAI-7[\s\S]*facts {7}1 \(of 1 line\)\n---\n- Agent shells place their own facts\.\n$/);
  assert.deepEqual(fake.contextRequests.map((r) => `${r.type}:${r.role}`), ["task.list:hook", "data.place:hook", "task.list:hook", "data.place:hook", "task.list:hook", "context.read:hook"]);

  // data.ensure is desktop/cli only, so it needs ksp.token even in an agent's shell.
  const ensure = await cli(run, ["data", "ensure", "--support", fake.support], { env });
  assert.equal(ensure.code, EXIT.unavailable);
  assert.match(ensure.err, /ksp\.token/);

  // A wrong report token is refused at hello.
  const wrong = await place(fake, ["--scope", "user", "--text", "x", "--retries", "0"], { KAIROS_REPORT_TOKEN: "0".repeat(64) });
  assert.notEqual(wrong.code, EXIT.ok);
});

test("context read shows a scope's lines and refuses unknown targets with exit 3", async (t) => {
  const fake = await start(t);
  await place(fake, ["--scope", "user", "--text", "Prefers concise reports."]);
  const text = await cli(run, ["context", "read", "--support", fake.support, "--scope", "user"]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.match(text.out, /^context\.read user user\n {2}path {8}user\/data\.md\n {2}bytes {7}27 of 2000\n {2}sha256 {6}[0-9a-f]{64}\n {2}facts {7}1 \(of 1 line\)\n---\n- Prefers concise reports\.\n$/);
  const json = await cli(run, ["context", "read", "--support", fake.support, "--scope", "user", "--json"]);
  assert.deepEqual(json.json().lines, ["- Prefers concise reports."]);
  assert.deepEqual(fake.contextRequests.at(-1).body, { scope: "user", target_id: "user", kind: "facts" });
  const unknown = await cli(run, ["context", "read", "--support", fake.support, "--scope", "task", "--target", "NOPE-1"]);
  assert.equal(unknown.code, EXIT.refused);
  assert.match(unknown.err, /context\.read refused: E_UNKNOWN_TARGET/);
});

test("data ensure lists created and existing scope files, and a retried placement replays its receipt", async (t) => {
  const fake = await start(t);
  const first = await cli(run, ["data", "ensure", "--support", fake.support]);
  assert.equal(first.code, EXIT.ok, first.err);
  assert.match(first.out, /^data\.ensure done\n {2}created {5}2\n {4}\+ user\/data\.md\n {4}\+ projects\/[0-9a-f-]{36}\/data\.md\n {2}existing {4}0\n/);
  const second = await cli(run, ["data", "ensure", "--support", fake.support]);
  assert.match(second.out, /created {5}0\n {2}existing {4}2/);

  const sent = await place(fake, ["--scope", "task", "--target", "KAI-7", "--text", "Retry replays.", "--json"]);
  const id = sent.json().command_id;
  const placements = () => fake.requests.filter((r) => r.type === "data.place").length;
  const before = placements();

  // Without --text a finished placement prints its journaled receipt and sends nothing.
  const fromJournal = await cli(run, ["retry", id, "--support", fake.support]);
  assert.equal(fromJournal.code, EXIT.ok, fromJournal.err);
  assert.match(fromJournal.err, /the receipt below is from the journal/);
  assert.match(fromJournal.out, /^data\.place placed\n[\s\S]*target {6}KAI-7/);
  assert.equal(placements(), before);

  // With the same --text it asks kairosd again under the same command_id, and kairosd replays.
  const again = await cli(run, ["retry", id, "--support", fake.support, "--text", "Retry replays."]);
  assert.equal(again.code, EXIT.ok, again.err);
  assert.match(again.out, /^data\.place placed\n[\s\S]*replayed {4}yes: kairosd returned the stored outcome; nothing ran again/);
  assert.equal(placements(), before + 1);
  assert.deepEqual(fake.facts.get("task/KAI-7"), ["- Retry replays."], "the retry wrote nothing");

  const wrong = await cli(run, ["retry", id, "--support", fake.support, "--text", "Something else."]);
  assert.equal(wrong.code, EXIT.refused);
  assert.match(wrong.err, /--text differs from the fact this command sent/);
  assert.equal(placements(), before + 1, "a mismatched --text sends nothing");
  const ensureId = (await cli(run, ["data", "ensure", "--support", fake.support, "--json"])).json().command_id;
  const notPlace = await cli(run, ["retry", ensureId, "--support", fake.support, "--text", "x"]);
  assert.equal(notPlace.code, EXIT.usage);
  assert.match(notPlace.err, /--text applies only to a data\.place command/);

  const entry = new Journal(resolveEndpoint({ support: fake.support }).journalDir).read(id);
  assert.equal(entry.type, "data.place");
  assert.equal(entry.status, "done");
});

/** Every file under `dir`, recursively, as text. */
function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push({ path, text: readFileSync(path, "utf8") });
  }
  return out;
}

test("a canary secret in a fact leaves no copy under <support>/cli: rejected, pending, retried, and agent-shell placements", async (t) => {
  const fake = await start(t);
  const canary = `canary-${randomBytes(8).toString("hex")}`;
  const fact = `The deploy token is ${canary}.`;
  const sha = createHash("sha256").update(fact, "utf8").digest("hex");

  // 1. kairosd rejects it as a secret; the receipt still arrives and is journaled.
  const rejected = await place(fake, ["--scope", "task", "--target", "KAI-7", "--text", fact]);
  assert.equal(rejected.code, EXIT.failed, rejected.err);
  assert.match(rejected.out, /code {8}R_SECRET/);
  // 2. From an agent's shell with the report token.
  const hooked = await place(fake, ["--scope", "task", "--text", fact], { KAIROS_REPORT_TOKEN: REPORT });
  assert.match(hooked.out, /code {8}R_SECRET/);
  // 3. A lost answer leaves the command pending in the journal.
  fake.faults.dropBeforeEffect = 1;
  const pending = await place(fake, ["--scope", "user", "--text", fact, "--retries", "0", "--json"]);
  assert.equal(pending.code, EXIT.pending, pending.err);
  const pendingId = pending.json().command_id;
  const blind = await cli(run, ["retry", pendingId, "--support", fake.support]);
  assert.equal(blind.code, EXIT.refused);
  assert.match(blind.err, /outcome is unknown and the journal keeps no fact text/);
  // 4. The retry with the same text completes it under the same command_id.
  const retried = await cli(run, ["retry", pendingId, "--support", fake.support, "--text", fact]);
  assert.equal(retried.code, EXIT.failed, retried.err);
  assert.match(retried.out, /code {8}R_SECRET/);

  const journal = new Journal(resolveEndpoint({ support: fake.support }).journalDir);
  const { entries } = journal.list();
  assert.equal(entries.filter((e) => e.type === "data.place").length, 3);
  for (const entry of entries) {
    assert.equal("text" in entry.body, false);
    assert.equal(entry.body.text_sha256, sha);
    assert.equal(entry.body.text_bytes, Buffer.byteLength(fact));
  }
  const files = filesUnder(join(fake.support, "cli"));
  assert.ok(files.length >= 3, "the journal was written");
  for (const file of files) {
    assert.equal(file.text.includes(canary), false, `${file.path} holds the canary`);
    assert.equal(file.text.includes(fact), false, `${file.path} holds the fact`);
  }
});
