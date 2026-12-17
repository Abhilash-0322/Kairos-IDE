// M7-C4 (docs/modules/m7-library.md section 11): a fresh export validates clean, and each
// section 7.1 failure is detected. Bundles are project-scoped (migration 0018): a task bundle is
// the task's view (project-wide, its module, what it committed, its module design file, its task
// folder); project and module bundles carry no task files. Plus the section 6.4 export re-check: a secret in a blob or a
// task file is left out and listed in `excluded`, never written.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BlobStore, validateBundle, writeBundle } from "@kairos/library";

let root;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "kairos-library-bundle-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const SECRET = "gh" + "p_" + "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8";
const uuid = () => randomUUID();

async function fixture(name, { secretBlob = false, secretTaskFile = false } = {}) {
  const dir = join(root, name);
  const blobs = new BlobStore(join(dir, "artifacts"));
  const taskId = uuid();
  const projectId = uuid();
  const project = { project_id: projectId, name: "Kairos Fixture", repository_path: null };
  const task = { task_id: taskId, key: "KAI-900", title: "Library fixture", status: "in-progress", project_id: projectId };
  const artifacts = [];
  const add = async (relative_path, content, extra = {}) => {
    const put = await blobs.put(Buffer.from(content));
    const row = {
      id: uuid(), project_id: projectId, module_id: null, origin_task_id: taskId, workspace_id: null, kind: "evidence", relative_path, hash: put.hash, size: put.size,
      media_type: "text/plain", retention_class: "task", redaction: "clean", producer_kind: "agent", producer_id: uuid(),
      label: null, doc_role: null, supersedes: null, created_at: new Date().toISOString(), head: true, ...extra,
    };
    artifacts.push(row);
    return row;
  };
  const v1 = await add("docs/design.md", "# Design v1\n", { kind: "document", retention_class: "pinned", doc_role: "architecture", media_type: "text/markdown" });
  await add("docs/design.md", "# Design v2\n", { kind: "document", retention_class: "pinned", doc_role: "architecture", media_type: "text/markdown", supersedes: v1.id });
  artifacts[0].head = false;
  await add("mockups/login.html", "<!doctype html><p>login</p>", { kind: "prototype", media_type: "text/html", module_id: "m7" });
  if (secretBlob) await add("leak.txt", `token ${SECRET}\n`);
  const links = [
    { id: uuid(), project_id: projectId, module_id: null, origin_task_id: taskId, target_kind: "url", target: "https://example.com/pr/1", label: "PR", link_type: "pull_request", position: 1, producer_kind: "user", producer_id: null, created_at: new Date().toISOString(), removed_at: null },
  ];
  const taskDir = join(dir, "tasks", "KAI-900");
  await mkdir(join(taskDir, "evidence", "run"), { recursive: true });
  await writeFile(join(taskDir, "data.md"), "- standing fact\n");
  await writeFile(join(taskDir, "plan.md"), "# Plan\n");
  await writeFile(join(taskDir, "evidence", "run", "out.txt"), "ok 1\n");
  await symlink("/etc/hosts", join(taskDir, "evidence", "hosts-link"));
  if (secretTaskFile) await writeFile(join(taskDir, "evidence", "env-dump.txt"), `export AWS=${"AKIA" + "Q3EXAMPLE7KEY2ZZ"}\n`);
  const designDoc = join(dir, "repo", "docs", "modules", "m7-library.md");
  await mkdir(join(designDoc, ".."), { recursive: true });
  await writeFile(designDoc, "# M7: Library\n");
  return { dir, blobs, project, task, artifacts, links, taskDir, designDoc };
}

async function exportOf(f, now, scope) {
  const taskScope = { kind: "task", task: f.task, modules: ["m7"], taskDir: f.taskDir, designDocs: [{ module_id: "m7", path: f.designDoc }] };
  return writeBundle({ destination: join(f.dir, "exports"), project: f.project, scope: scope ?? taskScope, artifacts: f.artifacts, links: f.links, blobs: f.blobs, appVersion: "test", ...(now ? { now } : {}) });
}

async function allBytes(dir) {
  const parts = [];
  for (const entry of await readdir(dir, { recursive: true })) {
    const path = join(dir, entry);
    if ((await lstat(path)).isFile()) parts.push(await readFile(path));
  }
  return Buffer.concat(parts).toString("latin1");
}

test("a fresh export validates clean, with every file listed and the layout of section 7", async () => {
  const f = await fixture("clean");
  const result = await exportOf(f);
  assert.match(result.path, /KAI-900-library-\d{8}T\d{6}Z$/);
  const report = await validateBundle(result.path);
  assert.deepEqual(report.errors, []);
  assert.equal(report.ok, true);
  assert.equal(report.task_id, f.task.task_id);
  assert.equal(report.project_id, f.project.project_id);
  assert.equal(report.scope, "task");
  const manifest = JSON.parse(await readFile(join(result.path, "manifest.json"), "utf8"));
  assert.equal(manifest.version, 2);
  assert.deepEqual(manifest.modules, ["m7"]);
  const paths = manifest.files.map((file) => file.path);
  assert.ok(paths.includes("records/project.json"));
  assert.ok(paths.includes("records/task.json"));
  assert.ok(paths.includes("design/m7/m7-library.md"));
  assert.ok(paths.includes("records/artifacts.json"));
  assert.ok(paths.includes("records/links.json"));
  assert.ok(paths.includes(`artifacts/${f.artifacts[0].id}/design.md`));
  assert.ok(paths.includes(`artifacts/${f.artifacts[1].id}/design.md`));
  assert.ok(paths.includes("task/data.md"));
  assert.ok(paths.includes("task/evidence/run/out.txt"));
  assert.deepEqual(manifest.excluded, [{ source: "task:evidence/hosts-link", reason: "symlink" }]);
  assert.equal(result.files, manifest.files.length);
  assert.ok(!(await readdir(join(f.dir, "exports"))).some((n) => n.endsWith(".partial")));
  // No device or install identity travels (master plan M7: a restored install gets a fresh one).
  assert.ok(!/install_id|device_id|machine_id/.test(JSON.stringify(manifest)));
});

test("a project bundle and a module bundle carry no task files, and validate clean", async () => {
  const f = await fixture("project");
  const whole = await exportOf(f, undefined, { kind: "project" });
  assert.match(whole.path, /kairos-fixture-library-\d{8}T\d{6}Z$/);
  const report = await validateBundle(whole.path);
  assert.deepEqual(report.errors, []);
  assert.equal(report.scope, "project");
  assert.equal(report.task_id, null);
  const paths = JSON.parse(await readFile(join(whole.path, "manifest.json"), "utf8")).files.map((file) => file.path);
  assert.ok(!paths.some((p) => p.startsWith("task/") || p.startsWith("design/") || p === "records/task.json"));
  const m7 = f.artifacts.filter((a) => a.module_id === "m7");
  const module = await writeBundle({ destination: join(f.dir, "exports"), project: f.project, scope: { kind: "module", module_id: "m7" }, artifacts: m7, links: [], blobs: f.blobs, appVersion: "test" });
  assert.match(module.path, /kairos-fixture-m7-library-/);
  assert.equal((await validateBundle(module.path)).ok, true);
  // A project-wide artifact smuggled into the m7 bundle is out of its scope.
  const mixed = await writeBundle({ destination: join(f.dir, "exports"), project: f.project, scope: { kind: "module", module_id: "m7" }, artifacts: f.artifacts, links: [], blobs: f.blobs, appVersion: "test" });
  assert.deepEqual([...new Set((await validateBundle(mixed.path)).errors.map((e) => e.code))], ["relationship_broken"]);
});

test("a task bundle refuses a resource of a module outside its view", async () => {
  const f = await fixture("view");
  f.artifacts[2].module_id = "m9";
  f.artifacts[2].origin_task_id = uuid();
  const result = await exportOf(f);
  const report = await validateBundle(result.path);
  assert.deepEqual(report.errors.map((e) => e.code), ["relationship_broken"]);
  assert.match(report.errors[0].message, /outside the task's view/);
});

test("a second export in the same second gets its own directory", async () => {
  const f = await fixture("twice");
  const now = new Date("2026-12-02T10:00:00Z");
  const a = await exportOf(f, now);
  const b = await exportOf(f, now);
  assert.notEqual(a.path, b.path);
  assert.equal((await validateBundle(b.path)).ok, true);
});

test("export leaves out secret-bearing blobs and task files and lists them in excluded", async () => {
  const f = await fixture("secrets", { secretBlob: true, secretTaskFile: true });
  const result = await exportOf(f);
  const reasons = result.excluded.map((e) => `${e.source.split(":")[0]}:${e.reason}`);
  assert.ok(reasons.includes("artifact:secret_detected"));
  assert.ok(result.excluded.some((e) => e.source === "task:evidence/env-dump.txt" && e.reason === "secret_detected" && e.rules.includes("aws_access_key")));
  assert.ok(!(await allBytes(result.path)).includes(SECRET));
  assert.equal((await validateBundle(result.path)).ok, true);
});

test("export leaves out a blob whose bytes no longer match its hash", async () => {
  const f = await fixture("corrupt");
  await writeFile(f.blobs.pathOf(f.artifacts[2].hash), "tampered");
  const result = await exportOf(f);
  assert.deepEqual(result.excluded.filter((e) => e.source.startsWith("artifact:")), [{ source: `artifact:${f.artifacts[2].id}`, reason: "blob_mismatch" }]);
  assert.equal((await validateBundle(result.path)).ok, true);
});

/** Exports a clean bundle, applies `mutate`, and returns the validation error codes. */
async function broken(name, mutate) {
  const f = await fixture(name);
  const { path } = await exportOf(f);
  const manifestPath = join(path, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const writeManifest = (m) => writeFile(manifestPath, JSON.stringify(m));
  await mutate({ path, manifest, writeManifest, f });
  const report = await validateBundle(path);
  assert.equal(report.ok, false);
  return [...new Set(report.errors.map((e) => e.code))].sort();
}

test("validation detects a changed file", async () => {
  assert.deepEqual(await broken("v-hash", ({ path }) => writeFile(join(path, "task", "plan.md"), "# Plam\n")), ["hash_mismatch"]);
});

test("validation detects a size change", async () => {
  assert.deepEqual(await broken("v-size", ({ path }) => writeFile(join(path, "task", "plan.md"), "# Plan, edited\n")), ["size_mismatch"]);
});

test("validation detects a missing file and an extra file", async () => {
  assert.deepEqual(await broken("v-missing", ({ path }) => rm(join(path, "task", "data.md"))), ["missing_file"]);
  assert.deepEqual(await broken("v-extra", ({ path }) => writeFile(join(path, "task", "notes.txt"), "added\n")), ["extra_file"]);
});

test("validation detects a symlink and an unsafe manifest path", async () => {
  assert.deepEqual(await broken("v-link", ({ path }) => symlink("/etc/hosts", join(path, "task", "hosts"))), ["symlink"]);
  assert.deepEqual(await broken("v-path", ({ manifest, writeManifest }) => {
    manifest.files.push({ path: "../outside.txt", sha256: "0".repeat(64), size: 0, role: "task_file" });
    return writeManifest(manifest);
  }), ["path_unsafe"]);
});

test("validation detects a bad manifest", async () => {
  assert.deepEqual(await broken("v-format", ({ manifest, writeManifest }) => writeManifest({ ...manifest, format: "zip" })), ["manifest_invalid"]);
  assert.deepEqual(await broken("v-json", ({ path }) => writeFile(join(path, "manifest.json"), "{not json")), ["manifest_invalid"]);
  const gone = await validateBundle(join(root, "no-such-bundle"));
  assert.equal(gone.ok, false);
  assert.equal(gone.errors[0].code, "manifest_invalid");
});

test("validation detects broken relationships", async () => {
  // An artifact that names another project, re-listed with a correct hash so only the relationship fails.
  assert.deepEqual(await broken("v-rel", async ({ path, manifest, writeManifest }) => {
    const recordPath = join(path, "records", "artifacts.json");
    const records = JSON.parse(await readFile(recordPath, "utf8"));
    records[2].project_id = randomUUID();
    const bytes = Buffer.from(JSON.stringify(records));
    await writeFile(recordPath, bytes);
    const { createHash } = await import("node:crypto");
    const entry = manifest.files.find((file) => file.path === "records/artifacts.json");
    entry.sha256 = createHash("sha256").update(bytes).digest("hex");
    entry.size = bytes.byteLength;
    await writeManifest(manifest);
  }), ["relationship_broken"]);
  // A supersedes that points outside the bundle.
  assert.deepEqual(await broken("v-sup", async ({ path, manifest, writeManifest }) => {
    const recordPath = join(path, "records", "artifacts.json");
    const records = JSON.parse(await readFile(recordPath, "utf8"));
    records[1].supersedes = randomUUID();
    const bytes = Buffer.from(JSON.stringify(records));
    await writeFile(recordPath, bytes);
    const { createHash } = await import("node:crypto");
    const entry = manifest.files.find((file) => file.path === "records/artifacts.json");
    entry.sha256 = createHash("sha256").update(bytes).digest("hex");
    entry.size = bytes.byteLength;
    await writeManifest(manifest);
  }), ["relationship_broken"]);
});

test("validation detects a secret added by hand, even with a matching manifest entry", async () => {
  assert.deepEqual(await broken("v-secret", async ({ path, manifest, writeManifest }) => {
    const bytes = Buffer.from(`key ${SECRET}\n`);
    await writeFile(join(path, "task", "plan.md"), bytes);
    const { createHash } = await import("node:crypto");
    const entry = manifest.files.find((file) => file.path === "task/plan.md");
    entry.sha256 = createHash("sha256").update(bytes).digest("hex");
    entry.size = bytes.byteLength;
    await writeManifest(manifest);
  }), ["secret_detected"]);
});
