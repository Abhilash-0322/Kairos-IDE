# KSP v1 schemas

The message contract between `kairosd` and its clients ([M4](../../../../../docs/modules/m4-ksp.md)). The validator in `packages/ksp/src/schema-core.ts` reads these files at runtime; no TypeScript type is ever the check.

## Dialect

JSON Schema 2020-12 with M4 section 10's closed subset of 25 keywords. The validator refuses to load a schema that uses any other keyword. `pattern` is ECMAScript with the `u` flag only. `$ref` resolves only within this directory. `additionalProperties` is never `false` on a message body, because unknown fields are ignored (M4 section 4.2).

## Files

| File | Holds |
|---|---|
| `messages.json` | The registry: one row per type (or variant). Role, class, capability, compatibility-core, and minor-gating checks read it. |
| `common.schema.json` | Shared types: `Uuid`, `Key`, `Dims`, `Exit`, `Err`, `Receipt`, `KspLimits`, `HostLink`, `SessionView`, error `details` shapes. |
| `envelope.schema.json` | The control envelope. It must accept and reject exactly what `pty/v1`'s does (a test runs both over `fixtures/envelope/`). |
| `identity.schema.json` | `hello`, `project.list`, `task.get`, `agent.get`, and the approved P-1 rows. |
| `sessions.schema.json`, `terminal.schema.json` | The M1 section 8 Phase 0 bodies. |
| `events.schema.json` | M4 section 6.5 events to clients. |
| `setup.schema.json` | Concrete first-project/repository/task writes with standard receipts, and keyed task-list views. Existing canonical identity views and command/receipt types are reused. |
| `analytics.schema.json` | Object-only request admission, known analytics input shapes, empty acknowledgments, and aggregate rows with required chars/4 labels. Strict content normalization follows documented wire projection. |
| `workspaces.schema.json`, `state.schema.json` | The approved AM4-02 and P-7 rows, and M9 section 7.6's remote rows (`workspace.fetch`, `workspace.push`, `workspace.pr_create`, `workspace.pr_view`, `workspace.remote_delete`, `repository.configure`). |
| `context.schema.json` | The Context group (M6 section 7): `data.place`, `data.ensure`, `context.read`, and M6 section 4.4's `PlacementReceipt`. |
| `reports.schema.json` | The Reports group ([M11](../../../../../docs/modules/m11-reports.md) section 8): `report.*` runs, unread tracking, and schedules. |
| `files.schema.json` | The Files group (draft [M17 files](../../../../../docs/modules/m17-files.md)): `file.list`, `file.read`, `file.stat`, `file.save`, and the `FileRoot` kinds. |
| `schedules.schema.json` | The Schedules group ([M8](../../../../../docs/modules/m8-task-agent.md) section 3.7, KAI-128): `schedule.*` scheduled agent launches, one-shot prompts to a live agent, and their two-day run history. |
| `fixtures/valid/<type>.<direction>.<n>.json` | Bodies that must pass. |
| `fixtures/invalid/<type>.<direction>.<n>.json` | Bodies that must fail, each with its expected code, JSON Pointer, and keyword. |

Registry row fields beyond M4 section 10's list: `group`, `phase` (outline items that build the body), `core` (compatibility core, M4 section 5.4), `hook_tokens` (which runtime-token kinds may send it on a `hook` connection, M4 section 5.2), and `direction` for events and binary rows.

Rows marked "Provisional" in their `$comment` are registered by approved amendments, but their owning module writes the body later. Only M4's own rules are fixed for them: a Mutation requires `command_id`, and a Mutation success carries `receipt`.

## Versioning

`v1/` holds every v1 minor. A field added in a minor carries `"$comment": "since 1.N"`. A new major gets a `v2/` directory, and `kairosd` keeps serving the compatibility core from `v1/`. Before the outline 2.3 freeze, minor stays 0 and every change is recorded in `CHANGELOG.md`.

## Types

`packages/ksp/src/ksp/types.generated.ts` is generated from these files by `node packages/ksp/scripts/gen-types.mjs` (build `packages/ksp` first). The M4-C3 test fails when it is stale.

`status.feedback` uses a narrow internal `Control` class for an acknowledged human label append, not a receipt-bearing domain mutation. The registry whitelist fixes its type, request kind, desktop/cli roles, no hook grants, non-core status, and object-only request/response schemas. The server admits it only while ready; the usage adapter acknowledges `{}` after commit and retains audit IDs internally. No command ID or automatic retry is introduced.

The analytics adapter projects documented wire fields before unchanged strict normalizers. Invalid known values and the whole `component_detail` dictionary stay intact. Query aggregates retain `estimate_method: "chars/4"` on every row. Generated types must be regenerated through the existing script, never hand-edited.

Analytics marks reference `identity.schema.json#/$defs/StatusView`, the accepted root-staged identity authority. Analytics defines no duplicate StatusView. Applying this patch requires that dependency; it is not standalone on the older published schema.

Setup rows retain their existing Mutation/Query classes, roles, guards and pre-freeze minor. The setup-specific definition suffix and aliases avoid generated-name collisions while preserving every registry reference and public schema slot. The daemon validates Git and performs existing storage commands; clients never write SQLite or supply internal repository identity.
