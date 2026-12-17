// M7-C3, the B3 canary-secret test (docs/modules/m7-library.md sections 6 and 11): credentials and
// terminal scrollback never reach an export bundle. Secret canaries are seeded in the task folder,
// in commit and link attempts, in a blob the library already holds (as if written before a
// scanner rule existed), and in the design file of the task's module, which a task bundle carries. A plain scrollback canary is seeded where Kairos keeps its own state.
// Every byte of the exported bundle is then searched for every canary.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { defaultDevelopmentProcess, encodeDevelopmentProcess } from "@kairos/domain/development";
import { ksp } from "@kairos/ksp";
import { BlobStore, LIBRARY_HANDLER_MODULE } from "@kairos/library";
import { openStorage, uuidv7 } from "@kairos/storage";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath, tempSupport } from "./helpers.mjs";
import { meta, TEST_MODULE } from "./identity-helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";

const rand = (n) => randomBytes(n).toString("hex").toUpperCase();
// Realistic secret shapes with a random body, so no fixed value can be special-cased.
const CANARIES = {
  aws: `AKIA${rand(8)}`,
  github: `gh${"p_"}${rand(18)}`,
  anthropic: `sk-${"ant-"}api03-${rand(16)}`,
  pem: `-----BEGIN ${"OPENSSH"} PRIVATE KEY-----\n${randomBytes(48).toString("base64")}\n-----END OPENSSH PRIVATE KEY-----`,
  url: `https://ci-bot:${rand(8)}@git.example.com/org/repo.git`,
};
const SCROLLBACK = `kairos-scrollback-canary-${rand(12)}`;
const pemBody = CANARIES.pem.split("\n")[1];
const needles = [CANARIES.aws, CANARIES.github, CANARIES.anthropic, pemBody, CANARIES.url, SCROLLBACK];

function bundleBytes(dir) {
  const parts = [];
  for (const entry of readdirSync(dir, { recursive: true })) {
    const path = join(dir, entry);
    if (lstatSync(path).isFile()) parts.push(readFileSync(path));
  }
  return Buffer.concat(parts);
}

test("B3 canary: no credential and no terminal scrollback reaches an export bundle", { timeout: 120_000 }, async (t) => {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks: 1 });
  const task = seed.tasks[0];

  // A blob the library already holds that carries a credential, committed straight through storage.
  {
    const storage = await openStorage({ supportDir: support, lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() }, appVersion: "test", handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE, LIBRARY_HANDLER_MODULE] });
    try {
      const put = await new BlobStore(join(support, "artifacts")).put(Buffer.from(`legacy notes\nANTHROPIC=${CANARIES.anthropic}\n`));
      const args = { id: uuidv7(), project_id: task.project_id, module_id: null, origin_task_id: task.task_id, workspace_id: null, kind: "evidence", relative_path: "legacy/notes.txt", hash: put.hash, size: put.size, media_type: "text/plain", retention_class: "task", redaction: "clean", producer_kind: "system", producer_id: null, label: null, doc_role: null };
      await storage.command("library.commit_artifact", args, meta("library.commit_artifact", args));
    } finally {
      await storage.close();
    }
  }

  // The task folder: authored files with credentials in them, and a clean one.
  const folder = join(support, "tasks", task.key);
  mkdirSync(join(folder, "evidence"), { recursive: true });
  writeFileSync(join(folder, "plan.md"), "# Plan\n\nExport the library.\n");
  writeFileSync(join(folder, "data.md"), `- deploy key is ${CANARIES.aws}\n`);
  writeFileSync(join(folder, "evidence", "env-dump.txt"), `GITHUB_TOKEN=${CANARIES.github}\n`);
  writeFileSync(join(folder, "evidence", "id_key.txt"), `${CANARIES.pem}\n`);
  writeFileSync(join(folder, "evidence", "remote.txt"), `origin ${CANARIES.url} (fetch)\n`);
  writeFileSync(join(folder, "evidence", "results.txt"), "42 passed\n");

  // The task's module design file: a clean one ships in the bundle, so a secret in it must not.
  const projectDir = join(support, "projects", task.project_id);
  mkdirSync(join(projectDir, "modules"), { recursive: true });
  const process = defaultDevelopmentProcess();
  process.modules = [{ id: "m7", name: "Library", file: "modules/m7-library.md", criteriaAccepted: false, implemented: false, qaAccepted: false }];
  process.links[task.key] = { phase: "implementation", step: null, moduleID: "m7", source: "human", updatedAt: new Date().toISOString() };
  writeFileSync(join(projectDir, "development.json"), encodeDevelopmentProcess(process));
  writeFileSync(join(projectDir, "modules", "m7-library.md"), `# M7\n\nstaging key ${CANARIES.anthropic}\n`);

  // Scrollback where Kairos keeps its own state: never a library source.
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 });
  mkdirSync(join(support, "logs"), { recursive: true, mode: 0o700 });
  writeFileSync(join(support, "run", "terminal-scrollback.log"), `$ make test\n${SCROLLBACK}\n`);
  appendFileSync(join(support, "logs", "kairosd.log"), `${JSON.stringify({ event: "terminal.output", text: SCROLLBACK })}\n`);

  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  try {
    await c.hello({ token, role: "cli", capabilities: [] });
    const commit = (extra) => c.request("library.commit", { command_id: uuidv7(), task_id: task.task_id, kind: "evidence", relative_path: "x.txt", ...extra });

    // Every way in for a credential or scrollback is refused.
    for (const value of [CANARIES.aws, CANARIES.github, CANARIES.anthropic, CANARIES.pem, CANARIES.url]) {
      const refused = await commit({ text: `value: ${value}\n` });
      assert.equal(refused.error?.code, "E_SECRET_DETECTED", value.slice(0, 12));
    }
    assert.equal((await commit({ path: join(folder, "evidence", "env-dump.txt") })).error.code, "E_SECRET_DETECTED");
    assert.equal((await commit({ path: join(support, "run", "terminal-scrollback.log") })).error.code, "E_SOURCE_REFUSED");
    assert.equal((await commit({ path: join(support, "logs", "kairosd.log") })).error.code, "E_SOURCE_REFUSED");
    assert.equal((await c.request("library.link", { command_id: uuidv7(), task_id: task.task_id, target_kind: "url", target: CANARIES.url, label: "repo" })).error.code, "E_SECRET_DETECTED");

    // Clean content and a redacted commit go in.
    assert.equal((await commit({ relative_path: "results.txt", path: join(folder, "evidence", "results.txt") })).ok, true);
    const redacted = await commit({ relative_path: "session-notes.md", text: `notes\nexport TOKEN=${CANARIES.github}\n`, redact: true });
    assert.equal(redacted.body.artifact.redaction, "redacted");
    await c.request("library.link", { command_id: uuidv7(), task_id: task.task_id, target_kind: "url", target: "https://git.example.com/org/repo", label: "repo" });

    const exported = await c.request("library.export", { command_id: uuidv7(), task_id: task.task_id, destination: join(support, "..", `canary-export-${rand(4)}`) });
    assert.equal(exported.ok, true, JSON.stringify(exported.error ?? null));
    assert.equal(exported.body.validation.ok, true, JSON.stringify(exported.body.validation.errors));
    const excluded = exported.body.bundle.excluded.map((e) => `${e.source} ${e.reason}`).sort();
    for (const source of ["task:data.md", "task:evidence/env-dump.txt", "task:evidence/id_key.txt", "task:evidence/remote.txt"]) {
      assert.ok(excluded.includes(`${source} secret_detected`), `${source} is excluded: ${excluded.join(", ")}`);
    }
    assert.ok(excluded.some((e) => /^artifact:.* secret_detected$/.test(e)), "the legacy secret blob is excluded");
    assert.ok(excluded.includes("design:m7/m7-library.md secret_detected"), `the module design file is excluded: ${excluded.join(", ")}`);

    // The canary search: every byte of every file in the bundle, including the manifest and records.
    const bytes = bundleBytes(exported.body.bundle.path);
    assert.ok(bytes.includes("42 passed"), "clean evidence is exported");
    assert.ok(bytes.includes("[REDACTED:github_token]"), "the redacted artifact is exported redacted");
    for (const needle of needles) assert.equal(bytes.includes(needle), false, `bundle contains canary ${needle.slice(0, 12)}...`);
    // And nothing in the receipt or the response carries a canary either.
    const response = JSON.stringify(exported);
    for (const needle of needles) assert.equal(response.includes(needle), false);
    // The bundle's records never include sessions, terminals, or tokens.
    const records = readdirSync(join(exported.body.bundle.path, "records")).sort();
    assert.deepEqual(records, ["artifacts.json", "links.json", "project.json", "task.json"]);
    assert.equal(createHash("sha256").update(readFileSync(join(exported.body.bundle.path, "manifest.json"))).digest("hex"), exported.body.bundle.manifest_sha256);
  } finally {
    c.close();
    daemon.stop();
    await daemon.stopped;
  }
});
