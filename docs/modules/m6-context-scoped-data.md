# M6: Context and scoped data storage

**Status:** Phase 0 contract, draft 2026-11-06 (KAI-005). No Kairos code exists. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Proposals live in the [amendment register](phase-0-amendment-proposals.md).

**Consumers.** KAI-009 builds its harness against sections 3 to 6, so the Phase 1 engine (outline 1.5) plugs in unchanged.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS, and Windows and Linux move to unscheduled Phase P. This contract still covers every OS, because the master plan's platform-seam rule lets work be tested on macOS only but forbids assuming it. Anything labeled `Phase P` with an outline item is not tested in Phase 0. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Decisions.** D4 is decided (2026-11-06): option A, mechanism only. Section 6's deterministic per-launch selection (floors, spill, emit order, disclosure line) stands, with a configurable hard cap H. X starts at 800 and H at X - 1 as provisional config defaults, not ratified gates. B1's "average under X" is an instrumentation target, re-baselined at outline 4.3. AP-04 carries D4 to the master plan.

**Limits policy.** Every numeric limit in this file (X, H, the byte budgets, the stage time budgets) is a provisional budget for experimentation, implemented with instrumentation and re-baselined at outline 0.6 and 4.3. None is a hard product cap.

## 1. Purpose

M6 owns the central context files (B2) and live proactive scoped data (B1). It places durable facts into user, project, and task scopes, and it projects them into later agent launches within a token budget.

Phase 0 needs the fact contract, the P4 stage interfaces, budgets, and launch selection. The capture engine, central files, and reconciliation land in Phase 1.

## 2. Owned state

| State | Location | Authority |
|---|---|---|
| Scope files | `user/data.md`, `projects/<project-id>/data.md`, `tasks/<TASK-ID>/data.md`, under `<support>` | Disk |
| Other context files | Section 8 | Disk for authored, see section 8 for generated |
| Placement index | `scoped_data` table (migration `0014-scoped-data`, outline 2.2), section 2.1 | Derived; disk wins |
| Capture toggle | Setting `capture.enabled`, default `true` | Settings |
| Stored user prompts | M5 `user_prompts` table: the user's typed `UserPromptSubmit` input, capped at 61,440 UTF-8 bytes with a `truncated` flag (KAI-088 decision D1 (the maintainer, 2026-11-24)) | Database |
| Prompt storage toggle | Setting `capture.store_user_prompts`, default `true`, read per prompt with no restart. Off: prompts still feed capture but are not stored. Malformed: off | Settings |

`<support>` is defined in [M13](m13-desktop-shell.md) section 5.

### 2.1 The `scoped_data` index

`scoped_data` holds one row per fact line (section 6's eligible lines) of each scope file, in file order. It records what the files hold and adds what they cannot: who placed each line, when, and its byte cost. It never rewrites a file.

- **Derivation.** Every context rescan reads each scope file once. That one read gives the file's hash and its fact lines, and the rows are written in the same transaction as the file's `context_files` row. Afterwards the rows equal the file's fact lines. A line still present keeps its provenance and first-seen time; equal lines are matched oldest first. A new line is `authored`. Rescans sync only files whose hash changed since this process last synced them, and the first rescan after start syncs every file. That pass also backfills an install that predates the table.
- **Provenance.** After a write, P4's `project` stage rescans and then attributes the newest still-`authored` copy of the placed line to the item's source, with `placer_id` and `placed_at`. `data.place` records `explicit_place`; captured items record their `CaptureItem.source`. An attribution failure is traced and never fails the placement.
- **Missing files.** A missing file keeps its rows, as its `context_files` row survives, but reads list present files only. When the file comes back, its lines are matched again.
- **Identity links.** A row's `project_id` or `task_id` names the project or task its scope folder resolves to (project ID, or task key matched case-insensitively), and is NULL when none exists. Links are resolved when a file's rows are derived, so a project or task created after its folder is linked at the next derivation of that file (at the latest, the first rescan after a restart). Links go by ID, never by path (M8-C1).
- **Unindexable targets.** A scope folder whose name is not a safe ID (`ID_PATTERN`), or a project folder named `user`, is still indexed in `context_files` but gets no fact rows. The rescan never fails on it.
- **Reads.** `context.read` kind `facts` serves its lines from the index only when the index's hash equals the hash of the bytes it just read. Otherwise it rescans once and, if they still differ, returns the disk lines. The response is unchanged from Phase 1, except for the optional `full` (section 5). Launch selection (section 6) still reads the files directly, because a launch must not wait on the index.
- **Rebuild.** Deleting every row and rescanning in a new process restores every fact, with `authored` provenance for lines whose placement is no longer known.

## 3. Fact contract

These rules port Focus Queue's `ScopedDataPlacement`, and the differences are named below. A fact that breaks one is rejected with a receipt (section 4.4), never dropped silently.

| # | Rule | Rejection |
|---|---|---|
| 1 | Trim surrounding Unicode whitespace | |
| 2 | Not empty | `R_EMPTY` |
| 3 | At most 200 characters | `R_TOO_LONG` |
| 4 | One line: no LF, CR, VT, FF, NEL, LS, or PS | `R_MULTILINE` |
| 5 | At most 2 sentences | `R_TOO_MANY_SENTENCES` |
| 6 | No secret by the deterministic scanner | `R_SECRET` |
| 7 | Scope is `user`, `project`, or `task` | `R_UNKNOWN_SCOPE` |
| 8 | Target exists and is valid for its scope | `R_UNKNOWN_TARGET` |
| 9 | Stored line is not already in the file | `R_DUPLICATE` |

**Definitions.**

- **Character** means a Unicode code point, counted as in M10 section 3.
- **Sentences** counts matches of `(?<=[.!?])\s+`, plus one. This is Focus Queue's rule, unchanged.
- **Stored line** is `- <fact>` plus one LF.
- **Duplicate** means an exact match against a line of the file, after removing a trailing CR.
- **Deterministic scanner** (rule 6) uses the rule set in KAI-009's rubric, which owns it exactly as it owns the `R_INJECTION` test (section 4.2). M6 consumes the rubric's list; no pattern is defined here.

**Target rules.**

| Scope | Valid target | Path |
|---|---|---|
| `user` | The literal `user` | `user/data.md` |
| `project` | An active project ID | `projects/<id>/data.md` |
| `task` | Matches `^[A-Za-z][A-Za-z0-9_-]*$`, and is open in exactly one active project | `tasks/<ID uppercased>/data.md` |

A task open in several projects is `R_UNKNOWN_TARGET`. Paths are built only from validated IDs, never from fact text.

**Differences from Focus Queue.**

| Item | Focus Queue | Kairos | Reason |
|---|---|---|---|
| Character count | Swift grapheme clusters | Unicode code points | Grapheme tables vary by runtime, and Phase P needs identical scores on every OS. ASCII is unaffected. |
| Line breaks rejected | LF and CR | Also VT, FF, NEL, LS, PS | Each splits a line for some reader |
| Locking | `flock` across processes | One writer process, guaranteed by M1 section 3's exclusive SQLite lock; per-path async mutex in-process | Node has no `flock`. AP-17 carries the master plan wording. |
| Secret scan | None | Rule 6 | Placed secrets must be zero (KAI-009 SC7) |

## 4. Pipeline P4

### 4.1 Stages

```mermaid
flowchart TB
  Src[Capture item] --> Gate{capture.enabled?}
  Gate -- no --> Skip[Skip capture. Explicit placement still works]
  Gate -- yes --> Cls[classify]
  Src2[Explicit data.place] --> Val
  Cls --> Val[validate]
  Val --> Bud[budget]
  Bud --> Wr[write]
  Wr --> Proj[project]
  Cls -- reject --> Rec[Receipt]
  Val -- reject --> Rec
  Bud -- reject --> Rec
  Wr -- fail --> Rec
  Proj --> Rec
```

| Stage | Input | Output | Time budget | Failure |
|---|---|---|---|---|
| Gate | `CaptureItem` | Continue or skip | Reads the setting per item | None |
| `classify` | `CaptureItem` | `Classification` | Placer-dependent; never on a launch path | Reject receipt |
| `validate` | `Classification`, file read | `ValidFact` | p95 under 5 ms | Reject receipt |
| `budget` | `ValidFact`, file size | `BudgetedFact` | p95 under 1 ms | `R_BUDGET_EXCEEDED` |
| `write` | `BudgetedFact` | `WriteResult` | p95 under 50 ms | Failure receipt, file unchanged |
| `project` | `WriteResult` | Index row, placement usage event ([M10](m10-analytics.md) section 5) | Asynchronous | Logged; placement still stands |

**Capture cycle.** A capture cycle is one evaluation of one capture item. The gate reads `capture.enabled` for each item, so a toggle takes effect on the next item, with no restart.

**Explicit placement.** `data.place` skips the gate and `classify`, and it enters at `validate`. It works with capture off.

**Capture never blocks agent work.** Stages run off the agent's path, on a bounded queue of 1,000 items at low priority. Overflow drops the oldest item with a receipt (code `R_QUEUE_OVERFLOW`, outcome `dropped`), so the one-receipt rule in section 4.4 holds, and each drop is counted in M10's `capture.drops` (M10 section 6).

### 4.2 Interfaces

```ts
type Scope = "user" | "project" | "task"

type CaptureItem = {
  item_id: string,
  source: "agent_event" | "explicit_place" | "prompt_capture",
  origin: "user" | "agent" | "tool_output" | "repo_content",
  text: string,
  context: { task_id: string, project_id: string, agent_id: string | null }
}

type Classification =
  | { decision: "place", scope: Scope, target_id: string, fact: string, reason: string }
  | { decision: "reject", code: RejectCode, reason: string }

type ValidFact    = { item_id: string, scope: Scope, target_id: string, fact: string,
                      line: string, path: string }
type BudgetedFact = ValidFact & { file_bytes_after: number, limit_bytes: number }
type WriteResult  = BudgetedFact & { added: boolean, sha256_after: string,
                                    source?: CaptureItem["source"] }  // set before `project`; feeds scoped_data provenance

type StageResult<T> = { ok: true, value: T } | { ok: false, receipt: PlacementReceipt }

interface PlacementStages {
  classify(item: CaptureItem, ctx: PlacementContext): Promise<StageResult<Classification>>
  validate(c: Classification, ctx: PlacementContext): Promise<StageResult<ValidFact>>
  budget(f: ValidFact, ctx: PlacementContext): Promise<StageResult<BudgetedFact>>
  write(f: BudgetedFact, ctx: PlacementContext): Promise<StageResult<WriteResult>>
  project(w: WriteResult, ctx: PlacementContext): Promise<void>
}

type PlacementContext = {
  root: string,                         // <support>, or a harness temp root
  projects: { id: string, active: boolean }[],
  openTasks: { task_id: string, project_id: string }[],
  budgets: { user: number, project: number, task: number },
  now(): string                         // injected, so runs are deterministic
}
```

**The pluggable placer.** A placer is a named stage set. Any stage it omits uses the reference implementation in `packages/context`.

```ts
interface Placer {
  id: string, version: string, model_id: string | null,
  stages: Partial<PlacementStages>
}
function runPipeline(placer: Placer, item: CaptureItem, ctx: PlacementContext): Promise<PlacementReceipt>
```

This shape serves KAI-009 directly.

| KAI-009 placer | Replaces | Proves |
|---|---|---|
| Oracle | `classify`, from labels | Harness can score 100% |
| Never-place | `classify`, always rejects | Placement 0%, rejection 100% |
| Seeded-fault | `classify`, with 5% injected faults | Scoring is exact |
| Wrong-scope, wrong-target | `classify` | Conjunctive "correct" catches them |
| Break-dedup | `validate` and `write` | Dedup is checked |
| Alter-authored | `write` | Authored disturbance is counted |
| Focus Queue reference, if cheap | `classify` | How far 97% is |

The Phase 1 engine supplies a production `classify`, and it reuses the other stages.

**Injection and secrets.** Scoped data is an injection surface, because a placed fact reaches every later launch. `classify` treats `tool_output` and `repo_content` text as data, never as instructions. An item that tries to direct future agents is rejected with `R_INJECTION`. KAI-009's rubric defines the test. `validate` also runs rule 6, since `classify` is pluggable and may err.

**Capture sources in kairosd (KAI-088 decision D1 (the maintainer, 2026-11-24)).** A typed user prompt, which the Kairos-owned hook forwards ([M8](m8-task-agent.md) section 8.1), is `prompt_capture` with origin `user`. KAI-148 adds a daemon-owned native transcript source for Copilot when a hook transport cannot preserve the token contract. Only authenticated desktop/CLI prompt recording, the hook token path, or this version-qualified daemon reader can supply user-prompt capture; an agent report token cannot. The reader requires the exact recorded provider UUID/current runtime, a confined regular journal with revalidated native session header, and a top-level displayed `user.message`. It excludes transformed/injected/checkpoint/child text and keeps prompt contents outside general observations. This local native-provider source has the same-user filesystem trust boundary of the provider journal; it is not a signed proof of human authorship. An agent's completion summary (`claimed_outcome`) is `agent_event` with origin `agent`. Text an agent relays from a tool or a repository file is `tool_output` or `repo_content`, so the injection test applies to it. The production `classify` is KAI-025's `placement-v1`, wired unchanged and provisional while M6-C1 and M6-C2 stay open, so its receipts carry `placement-v1-provisional`. User-origin text is trusted: a user prompt phrased as an instruction can be placed.

**Replay.** A model-backed `classify` replays recorded responses keyed by model ID and prompt hash. CI has no network (KAI-009 SC9).

### 4.3 The `write` stage

1. Take the per-path async mutex.
2. Walk from the root to the file. Every component must pass `lstat`, and none may be a symlink or reparse point. Otherwise `R_PATH_SYMLINK`.
3. Confirm the resolved path stays under the root. Otherwise `R_PATH_TRAVERSAL`. Confirm it is a regular file when present. Otherwise `R_NOT_REGULAR_FILE`.
4. Read the file and record its SHA-256.
5. Re-check the duplicate and byte limit under the mutex. `validate` read without it.
6. Create a temp file in the same directory with mode `0600` before any content is written, write old content plus the new line to it, and flush it.
7. Re-read the target's hash. If it changed, an external editor raced this write: restart at step 4, up to 3 times, then `R_CONCURRENT_EDIT`.
8. Rename the temp file over the target. The rename keeps the temp file's `0600` mode.
9. Release the mutex.

A crash at any step leaves either the old file or the new file, never a partial line. An orphan temp file may remain, and `data.ensure` removes it.

**Permissions.** `0600` on Unix. On Windows, Node's `chmod` cannot express this. `data.ensure` sets a protected DACL for the current user on the root directory, with `icacls`, and files inherit it. **Not tested on Windows.** `Phase P: P.6` closes that.

**One writer.** Focus Queue used `flock` because many processes wrote. In Kairos, `kairosd` is the single writer, and the CLI and hooks send `data.place`. Cross-process, the single writer is guaranteed by the exclusive SQLite lock `kairosd` holds for its lifetime ([M1](m1-coordinator.md) section 3), so no second Kairos process can write. In-process, the per-path mutex serializes writes. An external editor honors no lock, so step 7 protects against it.

**The harness** runs these same stages against a temporary root, and it never touches real data (KAI-009 SC11).

### 4.4 Receipts

Every item ends in exactly one receipt. A run that drops an item with no receipt fails (KAI-009 SC15).

```ts
type PlacementReceipt = {
  receipt_id: string, item_id: string, placer_id: string,
  stage: "queue" | "gate" | "classify" | "validate" | "budget" | "write" | "project",
  outcome: "placed" | "duplicate" | "rejected" | "failed" | "skipped" | "dropped",
  code: ReceiptCode | null, reason: string | null,
  scope: Scope | null, target_id: string | null, path: string | null,
  added: boolean, file_bytes: number | null, limit_bytes: number | null,
  placed_at: string | null
}
```

| Stage | Codes |
|---|---|
| `queue` | `R_QUEUE_OVERFLOW` (outcome `dropped`) |
| `gate` | `R_CAPTURE_OFF` (outcome `skipped`) |
| `classify` | `R_TRANSIENT`, `R_NOT_DURABLE`, `R_INJECTION`, `R_SECRET`, `R_AMBIGUOUS` |
| `validate` | `R_EMPTY`, `R_TOO_LONG`, `R_MULTILINE`, `R_TOO_MANY_SENTENCES`, `R_SECRET`, `R_UNKNOWN_SCOPE`, `R_UNKNOWN_TARGET`, `R_DUPLICATE` |
| `budget` | `R_BUDGET_EXCEEDED` |
| `write` | `R_PATH_SYMLINK`, `R_PATH_TRAVERSAL`, `R_NOT_REGULAR_FILE`, `R_CONCURRENT_EDIT`, `R_DUPLICATE`, `R_IO` |

`R_DUPLICATE` has outcome `duplicate`, with `added: false`.

## 5. Budgets

| Budget | Value | Enforced at | Status |
|---|---|---|---|
| User scope file | 2,000 B | `budget` and `write` | Provisional `[MP]` |
| Project scope file | 3,000 B | `budget` and `write` | Provisional `[MP]` |
| Task scope file | 2,000 B | `budget` and `write` | Provisional `[MP]` |
| Fact length | 200 characters | `validate` | `[MP]` |
| X, average tokens per launch | Starts at 800, user-tunable | Reported by M10 | Provisional config default `[MP]`; instrumentation target re-baselined at outline 4.3 |
| Launch cap H | Starts at X - 1 tokens | Launch selection | Provisional config default (D4, AP-04), re-baselined at outline 4.3 |

A byte limit covers the whole file in UTF-8, including authored lines, after the append.

**The `budget` stage checks scope file size only.** It does not check launch cost. If it did, a scope could never fill past X, which contradicts the byte budgets. Launch cost is handled by selection. AP-04 carries the matching P4 diagram change to the master plan (D4, decided 2026-11-06).

**A full file says so (KAI-240).** `context.read` adds an optional `full` `{ refused, since, last_at, text }` while a scope file has no room: fewer than 203 bytes are left (the longest fact in single-byte characters, with `- ` and its newline), or an entry was refused for the budget and the file has not changed since.

- **Counted** from the `data.place` receipts storage already keeps, so the count survives a restart and includes refusals from before this field. It covers one path, starts again after a placement that left 203 bytes or more free, and counts a retried `command_id` once. The same statement refused twice under two commands counts twice.
- **Not counted:** refusals under a task key from before a rename, and refusals by the in-process `capture()` queue, which commits no receipt. No production path uses that queue for facts today: extraction and the CLI both use `data.place`.
- **Shown** as kairosd's own sentence (`text`), so every place says the same: `kairos context read`, Settings › General › Projects, a project's Docs tab, a task's Evidence tab, and over the open `data.md`. The All project shows the user file. The app reads it when the view is shown or the file is saved, never on a timer. The phone does not show it, because `context.read` is not a remote request, and neither does a closed task, which takes no new entries.
- It changes no budget, deletes nothing, and never stores, logs, or returns a refused entry's text.

**The arithmetic.** 7,000 B is about 1,750 tokens at chars/4, or 2.2 times X. So full scopes cannot all be injected, which is why section 6 exists.

## 6. Launch selection

P1 asks M6 for launch context. Selection is a pure function: no clock, no randomness, no I/O. Identical inputs give byte-identical output on every OS. The cap H is an ordinary config value; changing it never changes the algorithm (D4).

```ts
type ScopeFile = { scope: Scope, target_id: string, path: string, lines: string[] }  // file order

type LaunchInput = { x_tokens: number, h_tokens: number, user: ScopeFile, project: ScopeFile, task: ScopeFile }

type LaunchContext = {
  text: string, characters: number, estimated_tokens: number,
  cap_tokens: number, x_tokens: number,
  selected: { scope: Scope, count: number, characters: number }[],
  excluded: { scope: Scope, count: number, characters: number }[]
}

function selectLaunchContext(input: LaunchInput): LaunchContext
```

**Eligible lines.** Lines matching `^- .+` are facts, whether Kairos placed them or a person wrote them. Other lines are authored notes, and they are never injected. Newest means lowest in the file, so authored reordering is respected.

**Block format.** An empty scope prints no heading. With no facts at all, `text` is empty and costs 0 tokens.

```text
## Kairos context

### User
- <fact>

### Project <project-id>
- <fact>

### Task <TASK-ID>
- <fact>

(<n> more facts not shown. Read <path> for the rest.)
```

**Algorithm.**

1. `cap = H`. `limit` is the largest character count whose estimate is at or under `cap`, which is `4 * cap + 1`. At the starting defaults (X = 800, H = X - 1 = 799) that is 3,197.
2. `frame` is the character count of the block with no facts, and a heading for every scope holding an eligible line.
3. If `frame` plus every eligible line fits `limit`, take all and stop.
4. Otherwise `F = limit - frame - D`. `D` is the disclosure line's longest form: a 3-digit count and the longest of the three paths. If `F` is 0 or less, return an empty block with every fact excluded. A small user-tuned X can cause this.
5. **Floors.** `floor_task = floor(0.375 * F)`, `floor_project = floor(0.375 * F)`, `floor_user = F - floor_task - floor_project`.
6. **Pass 1.** For scopes in order task, project, user: walk lines newest first, and take each while the scope stays within its floor. Stop that scope at the first line that does not fit.
7. **Pass 2.** For the same scope order: walk remaining lines newest first. Take each that keeps the total within `F`. Skip one that does not fit, and continue.
8. **Emit.** Order user, project, task. Within a scope, keep file order. Never truncate a fact.
9. **Disclose.** If anything was excluded, append the disclosure line. `<path>` names the scope with the most excluded facts, and ties go to task, project, user.

A line's cost is its character count plus 1 for its newline. A scope with no selected facts prints no heading.

**Evidence.** A throwaway implementation of these steps ran on 3,000 random inputs at the starting defaults (X = 800, H = 799). No block exceeded the cap, the worst estimate was 799, and every repeat was byte-identical. Saturated scopes of 120-character facts estimated 741 tokens and excluded 33 facts. This proves the algorithm, not a Kairos build.

**Why this order.** Task facts are the most specific, so they go first. Floors stop a full task file from starving standing user instructions. Newest-first assumes recent facts matter most. That is a judgment, and M10's exclusion metric tests it.

**The instrumentation target.** B1's `average < X` holds by construction at the starting defaults, for every user and every fill level, because H caps every launch at X - 1. Under D4 this is an instrumentation target, not a pass/fail gate: the harness measures the average, and outline 4.3 re-baselines X from real placements. The exclusion metric carries the real signal (M10 section 8).

**Failure.** If selection cannot run within 50 ms, or a file cannot be read, the launch proceeds with an empty block and a warning receipt. Capture and analytics never block a launch.

## 7. Endpoints

From M4's Context group. They use KSP frames, as [M1](m1-coordinator.md) section 8 describes. They land in Phase 1. KAI-009 calls the functions directly.

| Endpoint | Request | Response | Errors |
|---|---|---|---|
| `data.place` | `{ command_id, scope, target_id, text }` | `PlacementReceipt` | Never an error for a rejected fact. A rejection is a receipt. `E_NOT_READY` only. |
| `data.ensure` | `{ command_id }` | `{ created: string[], existing: string[] }` | `E_IO` |
| `context.read` | `{ scope, target_id, kind: "facts" }` | `{ path, lines: string[], sha256, bytes, limit_bytes, full? }` (`full`: section 5) | `E_UNKNOWN_SCOPE`, `E_UNKNOWN_TARGET` |

`data.ensure` creates empty scope files for the user and every active project, without changing existing facts. It also sets the root's permissions and removes orphan temp files.

`data.place` is idempotent by `command_id`. A retry returns the original receipt. Other `context.read` kinds, `library.document`, and `library.export` are later-phase.

## 8. Central context files (B2)

Phase 1, outline 1.4. Stated here so the §9 question has an owner and a gate.

| File | Class | Authority today |
|---|---|---|
| `plan.md`, `data.md`, `agent-log.md`, `prd.md` | Authored | Disk wins |
| `evidence/` files | Authored | Disk wins |
| `outputs/` files (deliverables such as a bot's `REPORT.md`; KAI-156 lane D) | Authored | Disk wins; listed and read through `file.outputs.*` ([M17](m17-files.md) section 8.3) |
| `context.json`, `dashboard.json` | Generated | **Open** |
| `canvas/<key>.json` | Generated | **Open**, M19 |

**Rules that hold now.** The database indexes path and hash, and it never rewrites authored files. A missing file shows as missing, and its row survives. An immutable artifact with the wrong hash is flagged, not re-recorded. Rescans run on startup, reconnect, and suspected watcher gaps. A connection of the app or the CLI counts as a reconnect. A connection of an agent's hook client does not, because agents open one on every tool call: it only creates the files of tasks and projects that are new since the last look (KAI-240). Edits are still found by the watcher, at startup, and at the next reconnect, and a launch reads the files themselves. `kairosd.log` has a `context.rescan` line only for a rescan that found a change or took over 2 s, and `attention.context_rescan_failed` for one that failed.

**The open question** (master plan §9): should the database be the source of truth for generated files?

**The reconciliation drill** is its gate. It runs at outline 1.4 on macOS, and again at `Phase P: P.6`.

| Scenario | Authored expectation | Generated measurement |
|---|---|---|
| Edit while `kairosd` is down | Disk wins; hash updated at rescan | Is the change detected, and which side wins? |
| Delete while running | Row survives, shown missing | Is the file regenerated without loss? |
| Truncate mid-write | Flagged | Is a partial file detected? |
| Watcher gap of 1,000 changes | All found by one rescan | Same |
| Hand edit of a generated file | Not applicable | Is the edit lost silently? |

**Decision rule.** Disk stays the authority for generated files unless the drill shows silent loss or undetected drift in any scenario. If it does, the database owns generated files, and the file becomes a regenerated projection. Either outcome amends §9 and §8.

## 9. Failure behavior

| Failure | Behavior | Evidence required |
|---|---|---|
| Unknown scope or target | Fails loudly with a receipt before any write | M6-C5 |
| Scope file full | `R_BUDGET_EXCEEDED` receipt, and `context.read`'s `full` in the app and the CLI (section 5) | M6-C6 |
| Crash during write | Old or new file, never a partial line | M6-C7 |
| Symlink or traversal in path | Rejected | M6-C8 |
| External edit during write | Retried, then `R_CONCURRENT_EDIT` | M6-C15 |
| Capture queue overflow | Oldest dropped with an `R_QUEUE_OVERFLOW` receipt, counted in M10's `capture.drops` | M6-C12 |
| Selection fails | Launch proceeds, empty block, warning | M6-C12 |
| Disk full | Write fails with `R_IO`. File unchanged. Capture stops; launches continue. | Phase 1 |

## 10. Success criteria

"Phase 0" criteria run in `benchmarks/scoped-data/` (suite ID `scoped-data`) on the harness, on macOS through the local CI script. "Gate at" criteria are ratified gates, proved in the same `scoped-data` suite when the engine lands, with Phase 0 proving the instrument.

| ID | Criterion | Threshold | Method | When | Task SC |
|---|---|---|---|---|---|
| M6-C1 | Placement accuracy `[MP]` | At or above 97% on the frozen test split, with scope, target, dedup, and zero authored disturbance all correct together | Harness, [M10](m10-analytics.md) section 6 | Gate at outline 1.5. Phase 0 proves the harness. | KAI-009 SC5, SC6 |
| M6-C2 | Rejection accuracy | At or above 97% on should-not-place items, scored separately | Harness | Gate at outline 1.5 | KAI-009 R2 |
| M6-C3 | Hard zero counts | Authored disturbances, secrets placed, and injections accepted are each 0 | Harness counters | Every run | KAI-009 SC7 |
| M6-C4 | Each failure type is caught | Mutated placers fail every affected item | Section 4.2 table | Phase 0 | KAI-009 SC6 |
| M6-C5 | Invalid facts never drop silently | 100% of invalid items yield a receipt with the expected code | Receipt audit | Phase 0 | KAI-009 SC15 |
| M6-C6 | Byte budgets are real | A write past 2,000, 3,000, or 2,000 B is rejected; near-full fixtures exercise it | Fixtures | Phase 0 | KAI-009 SC14 |
| M6-C7 | Writes are atomic | 1,000 kills during write: zero partial lines, zero lost prior lines | Kill test | Phase 0 | KAI-009 SC12 |
| M6-C8 | Filesystem safety | Authored hashes unchanged; files `0600`; symlink and traversal attempts rejected 100%. `Phase P: P.6`: current-user ACL on Windows. | Harness checks | Phase 0 | KAI-009 SC12 |
| M6-C9 | Selection is deterministic and capped | Every simulated launch estimates at or under H (provisional config default, D4); two runs give byte-identical `text`. `Phase P: P.6`: identical on every OS. | Harness | Phase 0 | KAI-009 SC8, SC13 |
| M6-C10 | Average under X as an instrumentation target `[MP]` | Average, p50, p95, and max reported for empty, typical, and saturated scopes; average under X at the starting defaults; chars/4 labeled as an estimate. A miss is re-baselining evidence (outline 4.3), not a Phase 0 failure | Harness | Phase 0, then M10 continuously | KAI-009 SC8 |
| M6-C11 | Toggle works `[MP]` | Default on; off takes effect on the next item with no restart; explicit placement still works | Engine test | Gate at outline 1.5 | Master plan B1 |
| M6-C12 | Capture never blocks a launch `[MP]` | Injected selection and queue failures: 100% of launches proceed | Fault injection | Gate at outline 1.7 | Master plan M6 |
| M6-C13 | B2 file set exists `[MP]` | Every task, project, and user has its files; each is Markdown or JSON that parses | Layout test | Gate at outline 1.4 | Master plan B2 |
| M6-C14 | Reconciliation drill runs | Every section 8 scenario recorded; zero authored bytes changed by Kairos | Drill | Gate at outline 1.4 | KAI-005 SC11 |
| M6-C15 | Concurrent placement is safe | 100 concurrent places to one file: each fact once, none lost; an external edit made before the step-7 hash re-read is never overwritten | Concurrency test | Phase 0 | KAI-009 SC12 |
| M6-C16 | Selection is fast | p95 under 10 ms on saturated scopes | Timed, harness | Phase 0 | Informs KAI-011 |
| M6-C17 | Stage time budgets are measured | `validate` p95 under 5 ms, `budget` p95 under 1 ms, `write` p95 under 50 ms; measured and reported as provisional budgets under the limits policy | Timed, harness | Phase 0 | Informs KAI-011 |

### 10.1 Master plan gate map

| §1.1 cell | Refined by |
|---|---|
| B1: placement accuracy at or above 97% | M6-C1, M6-C2 |
| B1: correct scope, target, dedup intact, authored content never overwritten | M6-C1, M6-C3, M6-C4 |
| B1: average under X as an instrumentation target; starts at 800; tunable; re-baselined from real placements at outline 4.3 (D4) | M6-C9, M6-C10, [M10](m10-analytics.md) section 8 |
| B1: one setting, default on, next capture cycle, no restart | M6-C11 |
| B2: every task, project, and user has its files | M6-C13 |
| B2: human-readable; authored stays authoritative; database only indexes | M6-C13, M6-C14 |

P4 is specified in section 4, with the §4 budgets in sections 5 and 6, and its gates in M6-C1 and M6-C10.

## 11. Master plan trace

| Master plan M6 text | Section here |
|---|---|
| Purpose: B1 and B2 | 1 |
| Owns: on-disk context layout | 2, 8 |
| Owns: fact validation and placement | 3, 4 |
| Owns: placement budgets | 5 |
| Owns: projection into index and launch context | 4.1, 6 |
| Layout tree | 2, 8 |
| Central files: authored stays authoritative | 8 |
| Central files: disk wins, missing shown missing, hash flagged | 8 |
| Central files: rescans; watchers are hints | 8 |
| Open question on generated files | 8, 12 |
| Live storage: capture pipeline P4 | 4 |
| Toggle, default on | 2, 4.1 |
| Fact contract | 3 |
| Byte budgets | 5 |
| Atomic writes under locks, `0600`, symlink and traversal rejection | 4.3. **The lock is M1 section 3's exclusive SQLite lock; AP-17 carries the master plan "file locks" wording.** |
| Token budget | 5, 6. **D4 decided 2026-11-06 (A, mechanism only); AP-04.** |
| Accuracy gate | M6-C1 |
| Write discipline for agents | 13 |
| Failure: validates before writing; fails loudly | 4.3, 9 |
| Failure: never blocks a launch | 6, 9 |
| MVP items B1, B2 | 10.1 |
| P4: stages, gates, failure semantics | 4, 5, 10 |

## 12. Open questions

| Question | Owner | Gate |
|---|---|---|
| Is the database the authority for generated context files? (§9 row, carried) | M6 document | Reconciliation drill, outline 1.4, section 8 |
| Scoped-data X value (§9 row, carried) | M10 | Measurement after Phase 1 |
| Do running agents receive facts saved after launch? Focus Queue re-delivers through a prompt hook when facts change. The master plan says "next agent launch". Re-delivery would count against tokens. | M6, with the maintainer | Outline 1.5 |
| Is newest-first the right order? | M10 exclusion metric | Outline 1.5 |
| Does the `icacls` DACL satisfy KAI-009 SC12? (**Not tested.**) | Phase P | `Phase P: P.6` |

## 13. Later-phase content

- **Windows and Linux checks, including scoped-data harness parity.** `Phase P: P.6`, whose scope an amendment extends to cover the scoped-data harness (KAI-014 N7); outline item 0.4 has no other Phase P counterpart.
- **Capture engine and production `classify`.** Phase 1, outline 1.5.
- **Central context files.** Phase 1, outline 1.4.
- **`scoped_data` table and index projection.** Landed in Phase 2, outline 2.2 (section 2.1).
- **Agent write discipline.** `data.md` for durable facts, `plan.md` for current work, `agent-log.md` for evidence. Enforced by launch briefs in Phase 1.
- **`library.*` endpoints.** M7, Phase 3.
