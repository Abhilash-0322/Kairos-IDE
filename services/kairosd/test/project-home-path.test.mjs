import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { expandProjectHome } from "../dist/project-setup/home-path.js";
import { draftOf } from "../dist/project-setup/ksp.js";

test("home shorthand expands on Linux, macOS and Windows", () => {
  assert.equal(expandProjectHome("~/projects/app", "/home/alex", "linux"), "/home/alex/projects/app");
  assert.equal(expandProjectHome("~/Documents/app", "/Users/alex", "darwin"), "/Users/alex/Documents/app");
  assert.equal(expandProjectHome("~", "C:\\Users\\Alex", "win32"), "C:\\Users\\Alex");
  assert.equal(expandProjectHome("~\\projects\\app", "C:\\Users\\Alex", "win32"), "C:\\Users\\Alex\\projects\\app");
  assert.equal(expandProjectHome("~/projects/app", "C:\\Users\\Alex", "win32"), "C:\\Users\\Alex\\projects\\app");
});

test("other paths and shell expressions are left unchanged", () => {
  for (const path of ["/tmp/app", "~other/app", "$HOME/app", "", "relative/app"]) {
    assert.equal(expandProjectHome(path, "/home/alex", "linux"), path);
  }
  assert.equal(expandProjectHome("~\\app", "/home/alex", "linux"), "~\\app");
});

test("wire drafts expand working, repository and document paths before setup", () => {
  const draft = draftOf({
    project_id: "01900000-0000-7000-8000-000000000001",
    folder_path: "~/projects", repository_path: "~/repo", documents: ["~/notes.md"],
  });
  assert.equal(draft.folder_path, expandProjectHome("~/projects", homedir()));
  assert.equal(draft.repository_path, expandProjectHome("~/repo", homedir()));
  assert.deepEqual(draft.documents, [expandProjectHome("~/notes.md", homedir())]);
});

test("project discovery and GitHub checks admit home shorthand on the wire", () => {
  const registry = ksp.kspRegistry();
  for (const path of ["~", "~/projects", "~\\projects"]) {
    assert.equal(registry.validateBody("project.discover", "request", { path }), null);
    assert.equal(registry.validateBody("project.github_check", "request", { directory: path, repository: "demo", create: true }), null);
  }
  assert.notEqual(registry.validateBody("project.discover", "request", { path: "~other/projects" }), null);
});
