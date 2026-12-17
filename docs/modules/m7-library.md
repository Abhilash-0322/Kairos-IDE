# M7: Agent resource library (Context, Evidence, Links)

**Status:** Draft, KAI-115, pending review. Written 2026-12-02 by the KAI-115 agent from master plan M7, contract row B3, and outline 3.8 (with the library part of 3.6). Revised the same day on the maintainer's instruction: resources belong to projects and their modules, not to tasks (section 4.3, migration 0018). Every number is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) M7, M18, and §2.1 rule 3 win over this file until amended. [M4](m4-ksp.md) fixes classes, receipts, and error rules. [M5](m5-storage.md) fixes the one-writer rule and migrations. [M6](m6-context-scoped-data.md) fixes the task folder layout (`<support>/tasks/<KEY>/`).

**Built by.** `packages/library/` (blob store, secret scanner, bundle writer and validator, storage handler module), `migrations/kairos/0016-artifacts.sql` and `0018-library-project-scope.sql`, `packages/ksp/schema/ksp/v1/library.schema.json` (bodies), `services/kairosd/src/library/` (service and handlers), `apps/cli/src/library.ts` (CLI), `apps/desktop/src/renderer/viewers/LibraryPanel.tsx`, `viewers/library.ts`, `api/library.ts`, and `mobile/PlansScreen.tsx` (viewer).

## 1. Purpose

The library is the durable, portable memory of what agents produced and consumed: documents, evidence files, prototypes, reports, and links. **Resources belong to a project**, and optionally to one of its modules; tasks are ephemeral and projects are not (the maintainer, 2026-12-02). A task draws its resources from its project and its linked module, and records itself only as the provenance of what it commits (section 4.3). Other modules commit through it: the canvas (M19, P10) commits finished mockups, and reports (M11, P6) commit report artifacts.

## 2. Owned state

| Thing | Where | Notes |
|---|---|---|
| Blobs | `<support>/artifacts/sha256/<first 2 hex>/<64 hex digest>` `[MP]` | Immutable, `0600`, directories `0700`. One blob per digest, however many rows name it |
| Staging | `<support>/artifacts/tmp/` | Temp files; anything older than 1 hour is removed at startup |
| `artifacts` table | `kairos.db` | One row per committed artifact version (section 4) |
| `library_links` table | `kairos.db` | One row per link record (section 4) |
| Export bundles | The caller's destination, default `<support>/exports/` | Plain directories (section 7) |

The library never rewrites authored files. Files in a task folder stay disk-authoritative (master plan Documents row, decision A); the library stores copies the caller chose to commit.

## 3. Write discipline

Files and SQLite never share a transaction ([MP] §2.1 rule 3). A commit runs in this order:

1. Validate the request (schema, project and task exist and agree, module known, name safe, source allowed, size cap).
2. Read the content (inline, or from `path`) and run the secret scanner (section 6). A hit refuses with nothing written.
3. Hash with SHA-256. When the blob already exists and its bytes hash to the digest, skip to step 5 (dedup). A blob whose bytes do not match is replaced through step 4, and the event is traced.
4. Write a temp file in `artifacts/tmp/`, `fsync` it, `rename` it to its final path, then `fsync` the parent directory.
5. Commit the row and the receipt in one storage transaction.

A crash between 4 and 5 leaves an orphan blob and no row. The retry with the same `command_id` finds no receipt, runs again, finds the blob, and commits. Orphan blob collection belongs to the retention sweep (section 10).

## 4. Data

### 4.1 `artifacts`

| Column | Type | Rule |
|---|---|---|
| `id` | TEXT PK | UUIDv7 |
| `project_id` | TEXT NOT NULL | FK `projects(id)`: the owner |
| `module_id` | TEXT NULL | NULL for a project-wide resource, else the development-process module it serves (`development.json` `modules[].id`, stored lowercase, 1 to 32 of `[a-z0-9_.-]`, for example `m7`) |
| `origin_task_id` | TEXT NULL | FK `tasks(id)`: provenance only, the task that committed it; NULL when committed to the project directly |
| `workspace_id` | TEXT NULL | FK `workspaces(id)`; the producing agent's workspace when known `[MP column]` |
| `kind` | TEXT | `document`, `evidence`, `prototype`, `report`, `other` |
| `relative_path` | TEXT | The artifact's name inside its project and module, a safe relative POSIX path: 1 to 255 bytes, segments not `.` or `..`, no leading `/`, no `\`, no NUL or control characters `[MP column]` |
| `hash` | TEXT | 64 lowercase hex, SHA-256 of the stored bytes `[MP column]` |
| `size` | INTEGER | Bytes, ≥ 0 `[MP column]` |
| `media_type` | TEXT | Given, or inferred from the extension; `application/octet-stream` otherwise |
| `retention_class` | TEXT | `pinned`, `task`, `cache` `[MP column]` |
| `redaction` | TEXT | `clean` (scanned, no hit) or `redacted` (hits replaced, section 6.3) |
| `producer_kind` | TEXT | `agent`, `user`, `system` |
| `producer_id` | TEXT NULL | Agent ID for `agent` |
| `label` | TEXT NULL | 1 to 200 characters |
| `doc_role` | TEXT NULL | `document` kind only: `guide`, `architecture`, `reference`, `plan`, `decision` (Focus Queue's `library document` roles plus two) |
| `supersedes` | TEXT NULL | FK `artifacts(id)`: the previous version of the same name (`project_id`, `module_id`, `relative_path`) |
| `created_at` | INTEGER | ms since epoch |

Rows are immutable. The **head** of a name is the row nothing supersedes. Default retention by kind: `document` and `report` are `pinned`; `evidence`, `prototype`, and `other` are `task`. `cache` is set only on request. The `task` class counts from the closure of the resource's origin task; a resource with no origin task is never swept by that rule.

**Dedup.** Blob level: equal bytes share one blob. Row level: a commit whose hash equals the head's hash at the same `(project_id, module_id, relative_path)` returns the head with `deduplicated: true` and inserts nothing. A different hash inserts a new row that supersedes the head.

### 4.2 `library_links`

| Column | Rule |
|---|---|
| `id` | UUIDv7 |
| `project_id`, `module_id`, `origin_task_id` | As artifacts |
| `target_kind` | `url` (http, https, or file URL) or `file` (absolute path) |
| `target` | 1 to 2,048 characters; secret-scanned (a URL with a token in it is refused) |
| `label` | 1 to 200 characters |
| `link_type` | 1 to 32 of `[a-z_]`; default `reference` |
| `position` | Recorded order within the project, starting at 1; unique per project |
| `producer_kind`, `producer_id`, `created_at` | As artifacts |
| `removed_at` | NULL, or when `library.unlink` removed it (rows are kept) |

### 4.3 Ownership and views (migration 0018)

The maintainer, 2026-12-02: tasks are ephemeral and projects are not, so resources belong to projects, and tasks draw them from their modules and design documents.

**Writes.** A write names its owner with `project_id`, or with `task_id`, which resolves to the task's project and is recorded as `origin_task_id`. When both are given they must agree (`E_INVALID_ARGUMENT`). `module_id` picks the scope: a module ID, or `null` for project-wide. When `module_id` is absent, a write with a task goes to the task's linked module (`development.json` `links[KEY].moduleID`), else project-wide. A module ID must name a module of the project's development process when the project has one (`E_NOT_FOUND`); a project without a process accepts any well-formed ID.

**A task's view** (`library.list` or `library.export` with `task_id`) covers:

1. the project-wide resources;
2. the resources of the task's linked module;
3. every version of any name the task committed to, in any scope;
4. the linked module's design file (`design_docs`), resolved like the Process view does: the repository's `docs/modules/<name>` first, then the project folder.

**A project's library** (`project_id`) covers every scope; with `module_id` it covers one module (`null`: project-wide only). Its `design_docs` lists every module's design file that exists.

Migration 0018 moved the 0016 rows: each took its task's project, `module_id` NULL, and its `task_id` as `origin_task_id`; link positions renumbered per project in recorded order.

## 5. KSP rows (`library.*`, Context group)

Schema: `library.schema.json`. Roles: `desktop` and `cli`; the hook role with the `report` token may send `library.commit`, `library.document`, `library.link`, `library.list`, and `library.get`. On a bound hook connection `task_id` defaults to the agent's task, a `project_id` must be that task's project (`E_ROLE_FORBIDDEN` otherwise), and `producer` is the agent. An agent may therefore read its project's whole library and write project-wide or to any module of its project. Remote access: `observe` for `library.list` only, scoped by its `task_id` like `task.get`, or by its `project_id` like `task.list` ([M12](m12-remote.md)); null for the rest, so the phone reads the list and never content.

| Type | Class | Request | Response |
|---|---|---|---|
| `library.commit` | Mutation | `command_id`, `project_id` and/or `task_id`, optional `module_id` (section 4.3), `kind`, `relative_path`, exactly one of `text` (UTF-8), `content_base64`, `path` (absolute, this machine); optional `media_type`, `retention_class`, `label`, `workspace_id`, `redact` (default false) | `{ artifact: ArtifactView, deduplicated, receipt }` |
| `library.document` | Mutation | As `library.commit` with `kind` fixed to `document`, plus `doc_role` (default `reference`) | Same |
| `library.list` | Query | `task_id` (the task's view) or `project_id` with optional `module_id`; optional `kind`, `include_history` (default false), `include_removed_links` (default false), `verify` (default false: each listed artifact also carries `verification`) | `{ project: { project_id, name }, task: { task_id, key, title } \| null, module_id?, modules, design_docs: [{ module_id, name, path, location, relative_path }], artifacts: ArtifactView[], links: LinkView[] }`, artifacts newest first, links in `position` order. `location` is `repository` or `project`, and `relative_path` is the design file's path inside it |
| `library.get` | Query | `artifact_id`; optional `content` (default false), `offset` (default 0) | `{ artifact: ArtifactView, verification: "ok" \| "mismatch" \| "missing", content_base64?, content_truncated? }`. `content` returns one 128 KiB chunk from `offset` (the control-body cap), and only when `verification` is `ok`; `content_truncated` says more bytes follow |
| `library.link` | Mutation | `command_id`, `project_id` and/or `task_id`, optional `module_id`, `target_kind`, `target`, `label`; optional `link_type` | `{ link: LinkView, receipt }` |
| `library.unlink` | Mutation | `command_id`, `link_id` | `{ link: LinkView, receipt }` |
| `library.delete` | Mutation | `command_id`, `id` (an artifact or link id); optional `expected_revision` | `{ item: "artifact" \| "link", id, revision, artifact? (the name's head before the delete), versions?, link?, blobs_removed, receipt }`. KAI-156. An artifact id deletes every version of its name (so no older version becomes the head) and then removes each blob no other artifact row names; a link id deletes the link row, an unlinked one too. `revision` is an artifact's version count less one (its first commit is 0) and 0 for a link; a stale `expected_revision` is `E_REVISION_CONFLICT` and changes nothing. An unknown id is `E_NOT_FOUND`, so a second delete with a new `command_id` is a clean not-found; the same `command_id` replays the receipt. Roles desktop and cli only, no report-token grant: an agent's report token adds evidence and never erases it. Blob removal runs after the commit under a per-hash lock that a commit also holds from its blob write to its row commit, so a delete never removes bytes a concurrent commit is about to name |
| `library.export` | Mutation | `command_id`, `task_id` (the task's view) or `project_id` with optional `module_id`; optional `destination` (absolute directory) | `{ bundle: { path, manifest_sha256, files, bytes, excluded: [{ source, reason }] }, validation: ValidationReport, receipt }` |
| `library.validate` | Query | `path` (absolute bundle directory) | `ValidationReport`: `{ ok, format, version, project_id, scope, task_id, files, errors: [{ code, path?, message }] }` |

`ArtifactView`: every section 4.1 column plus `head` (boolean). `LinkView`: every section 4.2 column.

Size caps: inline content at most 160 KiB encoded (the 256 KiB control body `[MP]` less base64 and envelope overhead); a `path` source at most 64 MiB.

Errors: `E_NOT_FOUND` (project, task, module, artifact, link, or path), `E_INVALID_ARGUMENT` (name, content source, size, URL), `E_PATH_SYMLINK`, `E_SECRET_DETECTED` (`details: { findings: [{ rule, line }] }`, never the matched text), `E_SOURCE_REFUSED` (`details.reason`: `credential_path`, `support_internal`, `not_regular_file`), `E_IDEMPOTENCY_CONFLICT`, `E_COMMAND_EXPIRED`.

## 6. Credentials and scrollback

### 6.1 The rule

Credentials and terminal scrollback never enter the library, so no export can carry them ([MP] B3). Three gates enforce it: commit, link, and export.

### 6.2 Source rules

- There is no `scrollback`, `terminal`, or `transcript` kind. Terminal bytes reach the library only if a caller passes them as content, which the source rules below refuse for Kairos's own stores.
- A `path` must be a regular file (not a symlink, device, or directory).
- A `path` inside the support directory is refused (`support_internal`) unless it is under `<support>/tasks/` or `<support>/projects/`. Terminal state, snapshots, runtime tokens, `kairos.db`, and logs all live outside those two folders.
- A credential-shaped path is refused (`credential_path`): a segment `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, or a basename `.env`, `.env.*`, `.netrc`, `.npmrc`, `.pypirc`, `credentials`, `credentials.*`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `id_dsa*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keychain`, `*.keychain-db`.

### 6.3 Secret scanner

Rules, each with an ID reported in `findings`: `private_key` (PEM private key header), `aws_access_key`, `github_token` (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), `anthropic_key` (`sk-ant-`), `openai_key` (`sk-` and 32+ token characters), `slack_token` (`xox[abposr]-`), `google_api_key` (`AIza` + 35), `stripe_key` (`sk_live_`, `rk_live_`), `jwt` (three base64url segments starting `eyJ`), `url_credentials` (`scheme://user:password@`), `secret_assignment` (`password`, `secret`, `api_key`, `access_token`, `auth_token`, `client_secret` followed by `:` or `=` and an 8+ character value that is not a placeholder such as `<...>`, `${...}`, `***`, or `xxxx`), and `kairos_token` (`KAIROS_*_TOKEN=` with a value).

A commit with a hit is refused with `E_SECRET_DETECTED`. With `redact: true`, a text artifact has each hit replaced by `[REDACTED:<rule>]` and is stored with `redaction: "redacted"`; a binary artifact (NUL in the first 8,000 bytes) cannot be redacted and is refused. Links are never redacted.

### 6.4 Export re-check

Export scans every file it is about to write, the module design files included. A file with a hit is left out and listed in `excluded` with `reason: "secret_detected"` and its rule IDs. The validator scans again, so a bundle edited by hand to add a secret fails validation.

## 7. Export bundle (decision A)

A bundle covers one scope: a task's view (section 4.3), a whole project, or one module of a project (`null`: project-wide only).

```
<destination>/<label>-library-<YYYYMMDDTHHMMSSZ>/      label: KEY, project-name slug, or slug-module
  manifest.json
  records/project.json     { project_id, name }
  records/task.json        { task_id, key, title, status, project_id }   (task bundles only)
  records/artifacts.json   ArtifactView[] (every version in scope, oldest first)
  records/links.json       LinkView[] (removed links included, with removed_at)
  artifacts/<artifact_id>/<basename of relative_path>
  design/<module_id>/<design file name>                                    (task bundles only)
  task/data.md, task/plan.md, task/agent-log.md, task/evidence/**         (task bundles only; regular files)
```

`manifest.json`: `{ format: "kairos.library.bundle", version: 2, created_at, project_id, scope: "project" | "module" | "task", module_id, modules, task_id, task_key, app_version, files: [{ path, sha256, size, role }], excluded: [{ source, reason, rules? }] }`. `module_id` is set only in a module bundle, `modules` (the view's modules) and `task_id` only in a task bundle. `role` is `record`, `artifact` (with `artifact_id`), `design_doc`, or `task_file`. It lists every file in the bundle except itself. The bundle carries no device or install identity, so an import mints a fresh one (master plan M7). Version 1 (task-owned, before migration 0018) is no longer written or accepted.

Writes go to `<name>.partial/` and the directory is renamed when complete, so a crash never leaves a bundle that looks finished.

### 7.1 Validation (`library.validate`)

The bundle is clean when every check passes:

1. `manifest.json` parses, `format` and `version` match, IDs are canonical UUIDs, and `scope`, `module_id`, `modules`, and `task_id` agree with each other.
2. Every path is a safe relative path inside the bundle, and nothing in the bundle is a symlink.
3. Every listed file exists with the listed size and SHA-256, and no unlisted file exists.
4. Records parse. Every artifact and link names the bundle's `project_id` and falls inside its scope: a module bundle's records are of its module; a task bundle's are project-wide, of its `modules`, or of a name the task committed to. Every `supersedes` names an artifact in the records. Every `artifact` file names a record whose `hash` and `size` match the file. Each role's files sit in its folder, and only a task bundle has `task_file` and `design_doc` files.
5. No file has a secret-scanner hit.

Error codes in the report: `manifest_invalid`, `path_unsafe`, `symlink`, `missing_file`, `extra_file`, `size_mismatch`, `hash_mismatch`, `record_invalid`, `relationship_broken`, `secret_detected`.

## 8. CLI

```
kairos library commit <relative_path> (--file <path> | --text <text>) [<scope>] [--kind evidence|prototype|report|document|other] [--retention pinned|task|cache] [--label <text>] [--media-type <type>] [--redact]
kairos library document <file> [--name <relative_path>] [--role guide|architecture|reference|plan|decision] [<scope>]
kairos library list [<scope>] [--kind <kind>] [--history] [--verify]
kairos library show <artifact_id> [--content]
kairos library link <url|path> --label <text> [--type <link_type>] [<scope>]
kairos library unlink <link_id>
kairos library delete <artifact_id|link_id> [--revision N]
kairos library export [<scope>] [--dest <dir>]
kairos library validate <bundle_dir>

<scope> = --project <id|name> and/or --task <KEY|id>, plus --module <id> or --project-wide
```

Every mutation prints its receipt and accepts `--command-id` and `--json`, as the other groups do. Outside an agent's shell a scope needs `--project` or `--task`. In an agent's tool shell, `KAIROS_REPORT_TOKEN` authenticates as `hook` and the task defaults to the agent's own. `list --task` prints what the task draws on, its module design file, and each artifact's scope (`m7` or `project`). `export` exits non-zero when its own validation fails; `validate` exits non-zero on any error. `delete` always connects with the CLI's own token (`library.delete` has no report-token grant), so it works from an agent's shell too; `--revision N` is the item's revision (see `library.delete` above).

## 9. Viewer (M18 part, outline 3.6)

A `library` workbench panel, opened from the Evidence panel's Library button. It starts on the task's view and has a **Task / Project** switch for the whole project's library. The list starts with the module design files (selecting one opens it as a document of the repository or project folder), then one section per scope: the view's modules (named from their design file), Project-wide, then other modules the task committed to. Inside a section, artifacts go in kind order, each with name, kind, size, short hash, retention class, and verification; a "this task" chip marks the task's own commits, and a hash mismatch or missing blob renders flagged. Selecting an artifact previews it (Markdown rendered, images inline, other text as text, binary as metadata only) with its scope and origin task. Links follow in recorded order with a scope chip. An Export button exports what is shown (the task's view or the whole project) and shows the bundle path and validation result. The phone's Plans screen has a Library segment showing the task's view through the same `LibraryList` component (read-only, live through `library.list` for the open agent's task, demo data on the demo bridge), per the mobile parity rule. The phone has no preview, design-file opening, project switch, or export, because `library.get` and `library.export` are not remote rows.

## 10. Not in this slice

A project-level entry point outside the task panel (for example a Library button per module in the Process view), retention sweeps and orphan-blob collection (beyond what `library.delete` removes), the two retention toggles (keep everything; export old tasks as a verified zip, then delete), bundle import into another installation (section 7.1 is its validator), architecture context cards, and library events on the event stream. They follow outline 3.8 in later work.

## 11. Success criteria

| ID | Criterion | Test |
|---|---|---|
| M7-C1 | A committed blob's bytes hash to its digest; the row commits only after the blob is renamed and synced | `packages/library/test/store.test.mjs` |
| M7-C2 | Equal bytes share one blob; an equal head is not re-inserted; a new hash supersedes the head | `store.test.mjs`, `services/kairosd/test/library.test.mjs` |
| M7-C3 | A seeded canary secret and a seeded scrollback canary never appear in any byte of an export bundle (B3) | `services/kairosd/test/library-canary.test.mjs` |
| M7-C4 | A fresh export validates clean; each section 7.1 failure is detected | `packages/library/test/bundle.test.mjs` |
| M7-C5 | Every mutation replays its receipt for the same `command_id` and refuses a reused one | `library.test.mjs`, `apps/cli/test/library-commands.test.mjs` |
| M7-C6 | The viewer flags a hash mismatch and never previews flagged bytes, shows the task's view in scope sections after its design files, and the phone screen lists the same rows | `apps/desktop/test/library-panel.test.mjs`, `mobile.test.mjs` |
| M7-C7 | Resources belong to the project: a task's commit lands in its linked module (or project-wide), its view holds project-wide, its module's, its own commits, and its module design file, and nothing of another module; module and project bundles validate clean; 0016 rows migrate with provenance and chains intact | `services/kairosd/test/library.test.mjs`, `packages/library/test/bundle.test.mjs`, `packages/storage/test/library-scope-migration.test.mjs`, `apps/cli/test/library-commands.test.mjs` |
