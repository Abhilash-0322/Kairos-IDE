# M20: Notifications and attention (Phase 1 part)

**Status:** Phase 1 partial contract, draft 2026-11-12 (KAI-024), revised 2026-11-15 for the D4 cold review (KAI-027). Each D4 finding's disposition is in KAI-024 `evidence/d4-dispositions.md`. It covers outline 1.9, the minimal attention path, only. No Kairos code implements it yet. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Changes this file needs from the master plan are proposals in the KAI-024 evidence folder (`amendment-proposals.md`), never silent edits.

**Scope.** Phase 1 builds attention records, their transaction rule, and the in-app status surfaces that exist in Phase 1. Device delivery (native OS notifications, email, iMessage), channel preferences, delivery receipts, and the Phase 3 sidebar and agent panes are later-phase content (section 13). Outline 3.x completes this document.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS. Nothing in this part is OS-specific; Phase 1 sends nothing to any OS notification service.

**Depends on.** [M8](m8-task-agent.md) for runtime states, `StatusView`, observation sources, and the completion contract. M4 (KAI-022) for `attention.set`, `event.subscribe`, and error codes. M5 (KAI-023) for tables and the P3 transaction. [M15](m15-agent-panes.md) and [M16](m16-sidebar-tracker.md) Phase 1 parts render section 7 in the outline 1.9a app.

## 1. Purpose

M20 tells the operator when an agent needs them or has finished with evidence, and never otherwise. In Phase 1 that means one durable attention record per qualifying state entry, written in the same transaction as the state change, and rendered with its source and age wherever status appears.

There is no inbox [MP]. Attention surfaces are the places status already renders; an attention record is what makes one of them call for the operator.

## 2. Owned state

| State | Location | Notes |
|---|---|---|
| Attention records | `attention` table, a projection of `attention.*` events. Created by M5's outline 1.9 migration (KAI-023, `1b6510e`), with section 3.4 rule 1's single `dedupe_key` index | Section 3 |
| Acknowledged state | `attention.acknowledged_at` | Phase 1 "unread" state [MP: "unread/badged state"]. KAI-127: a record is unread while `acknowledged_at` is null or older than `updated_at`; an unread turn end or completion is "ready for review" (green), a read one "idle" (gray) |
| Attention events | `events` | Section 6 |
| Device channel preferences, delivery receipts | Not built in Phase 1 | Section 13 |

The `attention` table is derived: replaying `attention.*` events from an empty table rebuilds it exactly (M20-C8).

## 3. Attention records

### 3.1 Kinds

| Kind | Raised when | Source required |
|---|---|---|
| `waiting_input` | Runtime enters `waiting_input` ([M8](m8-task-agent.md) section 6.2 row 6) | `hook` or `transcript` |
| `waiting_approval` | Runtime enters `waiting_approval` | `hook` or `transcript` |
| `blocked` | Runtime enters `blocked` | `hook` or `transcript` |
| `completed` | A completion record is accepted with `verified: true` ([M8](m8-task-agent.md) section 9) | `hook` (`agent.report`) |
| `failed` | Runtime enters `failed` from a hook or `agent.report` (M8 row 9) | `hook` |
| `requested` | An agent calls `attention.set` with a reason that changes no runtime state (section 4) | `hook` |
| `runtime_fault` | Kairos's own supervision finds a fault (section 3.2) | Coordinator |

Kinds `waiting_input`, `waiting_approval`, and `blocked` are F2's "blocked or waiting on a prompt" [MP]. Kind `completed` is F2's "completion with explicit evidence" [MP].

**Idle or question (KAI-105, the maintainer 2026-11-30).** A `waiting_input` record says which kind of wait it is. When an observation enters `waiting_input`, the status engine passes its `wait_reason` ([M8](m8-task-agent.md) section 8.5) to `session.record_observation`, and that reason sets the record:

- `turn_end` sets summary "Idle, ready for the next prompt".
- `question` sets summary "Asked a question" and reason `question`, the same reason an `attention.set` question raise records.

The phone labels a `waiting_input` record **Ready for review** until someone views it, then **Idle** (KAI-127), or **Has a question** when its reason is `question`. Q2 A is unchanged: every turn end still raises a record. A question asked in plain text at the end of a turn has no distinct signal, so its record reads as a turn end (claude-code issue 93872).

**Provider errors (KAI-127).** A provider's API error enters `blocked` through its own event: Claude's `StopFailure` hook, Claude's transcript `assistant:api_error`, and Kimi's `turn.ended.failed` (`PROVIDER_ERROR_EVENTS` in `packages/domain/src/format-status.ts`). Surfaces tell it apart from a block the agent reported by the record's or view's `channel`, and show it as `error` in red.

### 3.2 Supervision faults

These are Kairos facts about its own supervision, not process exit or silence. Each raises one `runtime_fault` with a `reason`.

| `reason` | Trigger | Scope |
|---|---|---|
| `launch_failed` | M8 section 6.2 rows 3 and 5 | Agent |
| `runtime_lost` | M8 row 14: the host lost a live session | Agent |
| `epoch_mismatch` | M8 row 15; [M1](m1-coordinator.md) section 7 row 5 | Agent |
| `identity_conflict` | A second conversation ID for one agent ([M8](m8-task-agent.md) section 3.4) | Agent |
| `live_after_end` | The host still reports a session Kairos recorded as ended (M1 row 11) | Agent |
| `host_unresponsive` | Host link `unresponsive` ([M1](m1-coordinator.md) section 6.1) | Host |
| `unmanaged` | The host reports a session with no record (M1 row 12) | Host |

Host-scoped records have no `agent_id` or `task_id`, by design; M8's B4 suite counts them apart ([M8](m8-task-agent.md) section 3.5). Every agent-scoped record traces to its task through `agent_id`. An `unmanaged` record names one host session that has no `sessions` row. Its ID goes in `host_session_id`, which has no foreign key, and never in `session_id`, which would break the foreign key to `sessions` (NEW-M20-1). M5 at `d14b023` (KAI-023) enforces this with two checks: `(reason IS 'unmanaged') = (host_session_id IS NOT NULL)`, and host-scoped rows have a null `session_id`. Two unmanaged sessions raise two records. Terminating one resolves the record whose `dedupe_key` names it.

### 3.3 Never raises a record

- Process exit, with any exit code or reason, including a signal death ([M8](m8-task-agent.md) row 11) [MP: "process exit alone never fires one"]. The status shows `failed · process` in place (the maintainer, Q1 A, 2026-11-15; revisit with outline 1.11 usage).
- Terminal silence of any length, and any terminal text [MP].
- A heuristic observation of any kind.
- A completion report stored `verified: false`.
- A repeated observation of a state the agent is already in (section 3.4).

### 3.4 Exactly one record per episode

An episode is one entry of an agent into a kind's condition. It starts at the `agent.status_changed` event that enters the state, and ends at the event that leaves it.

1. **One open record per condition.** Each record carries a `dedupe_key`, and a partial unique index on `dedupe_key` where `resolved_at IS NULL` enforces one open record per key. The key is never null, so SQLite's rule that NULLs are distinct in a unique index cannot let duplicates through (KAI-027's reviewer confirmed that rule with a test).

   | Scope and kind | `dedupe_key` |
   |---|---|
   | Agent, any kind except `runtime_fault` | `agent:<agent_id>:<kind>` |
   | Agent, `runtime_fault` | `agent:<agent_id>:runtime_fault:<reason>`, plus `:<session_id>` for `live_after_end` |
   | Host, `host_unresponsive` | `host:host_unresponsive` |
   | Host, `unmanaged` | `host:unmanaged:<host_session_id>` |

   Two different faults on one agent, such as `runtime_lost` and `identity_conflict`, therefore stay two records.
2. **Raise on transition, not on observation.** A record is raised only when the effective state ([M8](m8-task-agent.md) section 8.3) changes into the condition. Duplicate hooks, a transcript confirming a hook, a reconnect replay, or a coordinator restart raise nothing, because the effective state did not change.
3. **Resolve when the condition ends.** Leaving the state resolves the record with `resolution: "cleared"`. Moving from `waiting_input` to `waiting_approval` resolves one record and raises the other.
4. **Debounce.** Re-entering the same kind within 10 s `[Proposed]` of its resolution reopens that record instead of raising a new one. An agent flapping between `running` and `waiting_input` therefore shows one record. A reopened record keeps its `acknowledged_at`, and its `updated_at` moves past it, so it reads unread again until acknowledged anew (KAI-127, section 4).
5. **`completed` and `failed`** are one per completion record and one per runtime entry into `failed`. They resolve when the runtime leaves the state or the user acknowledges them.
6. **A new runtime generation** resolves every open agent-scoped record of the previous generation with `resolution: "superseded"`.
7. **Every raise appends exactly one event, in its own transaction.** `attention.set` `op: "raise"` is a Mutation, and M4 section 6.6 requires one semantic event per mutation [MP M4 eventing]. A raise therefore never changes the table without an event, so replay rebuilds it exactly (section 2, M20-C8). There are three outcomes:
   - It opens a record (rule 2): `attention.raised`.
   - It finds its key open, as a second `requested` raise does, since that changes no state and rule 2 cannot apply. The open record takes the newest `reason` and `summary` and increments `raise_count`: `attention.updated`.
   - It opens nothing and finds nothing open, for example when the process is no longer live, or its state loses to a newer observation: `attention.raise_unapplied`, which changes no row, matching M8 section 6.2 row 18's `applied: false`.

   A raise is never refused for rate and never duplicated. There is no journal-side coalescing: subscribers may receive many `attention.updated` events for one record, and the P2 queue bounds what each client holds (section 6).

### 3.5 Record shape

```ts
type AttentionRecord = {
  attention_id: string,                 // UUIDv7
  scope: "agent" | "host",
  agent_id: string | null, task_id: string | null,
  session_id: string | null,            // agent scope only; always null for host scope
  host_session_id: string | null,       // unmanaged only: the host's session ID; no foreign key
  runtime_id: string | null,
  kind: "waiting_input" | "waiting_approval" | "blocked" | "completed" | "failed"
      | "requested" | "runtime_fault",
  reason: string | null,                // runtime_fault reason or attention.set reason
  dedupe_key: string,                   // section 3.4 rule 1; never null
  summary: string,                      // at most 200 characters; agent-authored for hook raises
  raise_count: number, updated_at: string, // section 3.4 rule 7
  source: "hook" | "transcript" | "process" | "coordinator",
  channel: string,                      // as in M8 observations
  raised_at: string, observed_at: string,
  status_event_seq: number,             // the agent.status_changed event that entered the condition;
                                        // for requested and runtime_fault, this record's own
                                        // attention.raised event, appended first in the same transaction
  completion_id: string | null,
  acknowledged_at: string | null,
  resolved_at: string | null, resolution: null | "cleared" | "acknowledged" | "superseded"
}
```

`source: "coordinator"` marks supervision faults. Kairos is the observer there, so these records are not ranked against provider sources.

**Secrets in `summary`.** For a hook raise, the agent writes `summary`, so no schema can promise it holds no secret. Master plan §2.2 scopes the no-secret promise to values Kairos injects. Kairos runs every `summary` through the log redactors that hold those values before it stores the record, so an injected secret never lands in `attention` or its events. Anything else an agent writes is the agent's text, shown as such.

**Acknowledgment persists.** `acknowledged_at`, once set, survives every later resolution. A waiting record the user acknowledged and whose state later clears ends with both `acknowledged_at` and `resolution: "cleared"`.

## 4. Endpoints

Names follow the master plan's M4 API table. M4 (KAI-022) owns schemas and error codes.

| Endpoint | Caller | Semantics |
|---|---|---|
| `attention.set` with `op: "raise"` | Agent, role `hook`, with M8's report token | `reason` ∈ `question`, `approval`, `blocked`, `failed`, `incomplete`, `interrupted`, `other`, plus `summary`. `question`, `approval`, `blocked`, and `failed` become an M8 observation (states `waiting_input`, `waiting_approval`, `blocked`, `failed`) and raise through section 3.4. The others raise `requested`, or update the open one (section 3.4 rule 7) |
| `attention.set` with `op: "acknowledge"` | User, role `desktop` or `cli` only | Sets `acknowledged_at`. Resolves `completed`, `failed`, `requested`, and `runtime_fault` records. Waiting and blocked records stay open until the state changes, and keep `acknowledged_at` when they resolve. KAI-127: an open record whose `updated_at` is past its `acknowledged_at` (reopened by section 3.4 rule 4) is acknowledged again, with a new `attention.acknowledged` event; otherwise a repeat returns `changed: false`. The app acknowledges an unread turn end or completion when the user views the agent ([M15](m15-agent-panes.md) §6.2) |
| `event.subscribe` | Roles `desktop` and `cli` | Durable cursor over `attention.*` and `agent.status_changed`; a client past retention re-snapshots [MP M4 eventing] |
| `task.get`, `agent.get` | Any client | Include the task's or agent's open attention records and the agent's `StatusView` |
| `attention.list` (P-7, approved 2026-11-15) | Roles `desktop` and `cli` | Query. Request `{ scope: "host", open: true, cursor: string \| null, limit: number }`; response `{ records: AttentionRecord[], next_cursor: string \| null }`, ordered by `raised_at`, then `attention_id`. Phase 1 accepts only `scope: "host"` and `open: true`; anything else gets `E_INVALID_ARGUMENT` |

The `reason` values match Focus Queue's `attention` verb (`approval`, `question`, `interrupted`, `incomplete`, `failed`), plus `blocked` and `other`. A raise is accepted only on a `hook` connection bound by M8's report token, and its `session_id` and `runtime_epoch` must equal that binding. Otherwise it gets `E_RUNTIME_TOKEN` (M4 `d415b71` section 9.1, KAI-022) and nothing is recorded, as [M8](m8-task-agent.md) section 8.4 says.

**Host-scoped snapshot (P-7).** Host records have no task or agent (section 3.2), so `task.get` and `agent.get` can never return them, and a client that recovers by snapshot would miss an open `host_unresponsive` or `unmanaged` record (KAI-027 D5 review, D5-M16-3). `attention.list` closes that gap. The maintainer approved P-7 on 2026-11-15. KAI-021 adds it to the master plan's M4 State group in one edit with P-1, and KAI-022 moves it from M4 section 6.1's proposed rows into the main index. Rejected alternatives: carrying open host records in the `hello` response, because overrun and cursor-expiry recovery (section 6) does not repeat `hello`; and a `daemon.status` read, because none exists in M1 or M4.

**Role split per `op`.** M4's role table gives `hook` all of `attention.set`, which would let an agent acknowledge its own completion record. M20 needs `op: "raise"` open to `hook`, and `op: "acknowledge"` open to `desktop` and `cli` only. A `hook` acknowledge gets `E_ROLE_FORBIDDEN`, and the connection stays. M4 section 5.2 (KAI-022, `bd6c522`) does this with a registry variant per `op`. That keeps the master plan's one `attention.set` name, with no API-table amendment.

## 5. Transaction rule

Every attention change commits in the same SQLite transaction as the state change that causes it [MP: outline 1.9; P3].

```text
observation or command
  -> M8 resolves the effective status (M8 section 8.3)
  -> one transaction:
       upsert observation
       update sessions.state                    (if changed)
       append agent.status_changed              (if changed)
       resolve the previous record + attention.resolved
       insert the new record   + attention.raised
       insert command receipt                   (if a command caused it)
  -> commit, then publish events to subscribers
```

- A crash before commit leaves none of it. A crash after commit leaves all of it. No state change exists without its attention record, and no record exists without its state change (M20-C1).
- Subscribers learn of a record only from committed events, so no surface shows an uncommitted record.
- Observations from the transcript reader, `agent.report` observations, and supervision faults from M1 take the same path inside the coordinator, without a command receipt: M8 makes observations telemetry ([M8](m8-task-agent.md) section 4). `attention.set`, and `agent.report` `stage` and `completion`, are Mutations, so their receipt joins the transaction. A raise's receipt always commits and names its outcome (`raised`, `updated`, or `unapplied`, section 3.4 rule 7). A raise that carries a state writes its observation in its own transaction, so the telemetry path's coalescing never applies to it.
- A launch fault (`launch_failed`, M8 section 6.2 rows 3 and 5) commits in the transaction that moves `agent.launch` to `failed`, which also carries `session.create`'s receipt (M5 section 6.3 rule 4; the maintainer, 2026-11-15).

## 6. Events

Every `attention.*` event names the `attention` aggregate: M5's `events.aggregate_type` is `attention`, and `aggregate_id` is the `attention_id`. So a subscriber can route without a lookup, every payload also carries `scope`, `agent_id`, and `task_id`, which are null for host scope.

| Event | Payload, beyond `attention_id`, `scope`, `agent_id`, `task_id` |
|---|---|
| `attention.raised` | The full `AttentionRecord` |
| `attention.reopened` | `status_event_seq` (section 3.4 rule 4) |
| `attention.updated` | `reason`, `summary`, `raise_count` (section 3.4 rule 7) |
| `attention.acknowledged` | `acknowledged_at`, client role |
| `attention.resolved` | `resolution`, `resolved_at` |
| `attention.raise_unapplied` | `reason`, `summary`, and why nothing opened (`not_live` or `state_not_entered`). Changes no row (section 3.4 rule 7) |

**Priority.** Attention events travel as subscription `event`s at P2, like every other event in M4 section 8.2. They are never lost silently. M20 recovers exactly as M4 section 7.5 (KAI-022 `12d6cc0`) says. After `event.overrun`, the client resubscribes from `resume_after`, and nothing is skipped. After `E_CURSOR_EXPIRED`, it subscribes with `after: null` first and reads the snapshot second: open records come from `task.get`, `agent.get`, and `attention.list`, all backed by the durable `attention` table. The reverse order would lose a record committed between the two steps. That is the master plan's P2 rule, "bounded queue + snapshot recovery". The master plan's P0 row ("input/save/approval/signal") covers the user's approval answers, which are commands, not the events that announce a wait.

## 7. In-app surfaces in Phase 1

Phase 1 has no sidebar tracker or Dockview panes; those are Phase 3. Every Phase 1 surface that shows an agent's status follows these rules:

| Surface | Phase 1 builder | Shows |
|---|---|---|
| `kairos` CLI status output | Outline 1.10 | `StatusView` and open records as text and JSON |
| Task and agent list in the usable-slice app | Outline 1.9a, [M16](m16-sidebar-tracker.md) Phase 1 part | `StatusView` and open record count per agent |
| Agent terminal header | Outline 1.9a, [M15](m15-agent-panes.md) Phase 1 part | `StatusView`, open records, acknowledge action |

Outline 1.9 asks for "in-app status surfaces", and 1.11 runs "project/task selection" in an app. Outline 1.9a, "Minimal usable-slice app", builds both app surfaces (the maintainer, HR-D5-1 option A, 2026-11-15; this settles P-6). KAI-021 adds item 1.9a to the outline. M15-C5 and M16-C3 run M20-C5 on the app, and M15-C8 and M16-C6 run M20-C7.

**Rendering rules.**

1. Every status renders its source and age [MP], as in `needs approval · hook · 3 min`. Age is `now - confirmed_at` from [M8](m8-task-agent.md) section 8.5. An uncorroborated hook state adds its marker, as in `idle · hook · unverified · 4 min` (M8 section 8.3 rule 8). Waiting states use KAI-105's words: `waiting_input` reads `idle` or `question` by its `wait_reason`, and `waiting_approval` reads `needs approval`. KAI-127: given the agent's records, a turn end whose record is unread reads `ready for review`, and a `blocked` from a provider error event reads `error`. Colors follow one rule, `statusTone` ([M15](m15-agent-panes.md) §6.2): blue working, orange needs you, green ready for review, gray idle, red error.
   **App surfaces (the maintainer via KAI-231, 2026-12-16):** the app shows only the state and how long ago it changed, as in `needs approval · 3 min` (`formatStateAge`, age `now - since`), with no attention count beside it. Running's activity, the source, and the `unverified` marker stay in the tooltip and in the CLI's `formatStatus` line. Stale still shows, as `running, stale · 3 min`. A minimal Supervise pane shows one of `blocked`, `failed`, `running`, `review`, `idle`, the most urgent in that order.
2. Stale renders as stale [MP]: `stale: true` shows the last state marked stale, never as fresh.
3. `running` with `activity: "unknown"` renders as "running, activity unknown" [MP].
4. A `completed` record shows `claimed_outcome` beside `validation_artifacts` [MP F2]. A completion stored `verified: false` shows as "claimed, not verified", with no attention styling.
5. Attention never steals focus [MP]. A new record changes no keyboard focus and moves no view; selecting it navigates.
6. Surfaces subscribe first and then load a snapshot (M4 section 7.5, "Subscribe before you read"), at first load and after a cursor expires, so nothing committed between the two is lost. Each event is a signal to re-read its record, never a delta to apply blindly [MP M16 pattern]. None polls. Host records come from `attention.list` (section 4, P-7).
7. **One formatter.** Rules 1 to 4 have exactly one implementation, `formatStatus(view, now)` in `packages/domain`, built at outline 1.9, with `formatStateAge` beside it for the app's short form (KAI-231). The `kairos` CLI and every app surface call it, so CLI and app text can never disagree (KAI-028 trace change T11). KAI-127: the CLI and the app both pass the agent's attention records from `task.get` or `agent.get`.

## 8. Limits

`[Proposed]`, re-baselined under the limits policy.

| Limit | Value |
|---|---|
| Open records per agent | One per kind, by section 3.4 |
| Re-entry debounce | 10 s |
| `summary` length | 200 characters; longer is truncated with a marker |
| `attention.set` raises per agent | Never refused for rate, and each appends one event (section 3.4 rule 7). The 64 KiB body limit and the 200-character `summary` bound each raise's cost |
| Committed event to display | p95 under 300 ms [MP §5.2 "Attention/status"] |
| Observation received to commit | p95 under 50 ms |

## 9. Failure behavior

| Failure | Behavior |
|---|---|
| Crash during the transaction | Nothing commits; the observation is re-derived from its source on restart, so the transition and its record happen once |
| Duplicate or replayed observation | No new record (section 3.4 rule 2) |
| Subscriber's cursor expires (`E_CURSOR_EXPIRED`) | It subscribes from the head, then re-snapshots (M4 section 7.5); open records come from `attention`, not replay |
| `attention.set` with a bad token | An unknown or revoked token gets `E_AUTH` at `hello`, and the connection closes. A raise for another session or epoch, or on a hook-token connection, gets `E_RUNTIME_TOKEN`. Nothing is recorded |
| `attention.set` acknowledge from role `hook` | `E_ROLE_FORBIDDEN`; nothing recorded; the connection stays |
| Raise flood | Each raise updates the open record and appends `attention.updated` (section 3.4 rule 7); never refused, so a real prompt is never lost |
| Event queue overrun | `event.overrun`; the client resubscribes from `resume_after` and misses nothing (section 6) |
| Host reports a session with no record | `unmanaged` record with `host_session_id` set and `session_id` null, so no foreign key can fail (section 3.2) |
| Coordinator restart | Open records survive; adoption that changes state resolves or raises through the same transaction rule |
| Projection disagrees with events | Rebuild the table from events; events are authoritative |

## 10. Success criteria

Suite `attention` (`packages/domain` with SQLite fixtures, plus suite `desktop-slice` in `apps/desktop/test/`, per M15 section 10 and M16 section 9) runs on macOS through the local CI script. The latency row runs on Mac16,8 under the quiet-state protocol through `pnpm run heavy`.

| ID | Criterion | Threshold | Method | Serves |
|---|---|---|---|---|
| M20-C1 | Same transaction `[MP]` | 100 injected crashes at each of the 6 section 5 steps: 0 states without their record, 0 records without their state, 0 broken foreign keys | Fault injection in the database worker | 1.9 |
| M20-C2 | Exactly one record per episode `[MP]` | 48 of 48 scripted sequences give exactly the expected records: repeated hooks, hook plus transcript, reconnect replay, coordinator restart, flapping under 10 s, a second `requested` raise (one record, `raise_count` 2), 60 raises in one minute (one record, newest summary), two unmanaged sessions (two records), and `runtime_lost` plus `identity_conflict` on one agent (two records). The unique index refuses 100% of 100 forced duplicates, including 20 with null `agent_id` | Fixture | 1.9 gate |
| M20-C3 | Silence and exit never notify `[MP]` | 0 records from 10 cases: 30 min silence on a simulated clock, exit 0, exit 1, SIGKILL, SIGSEGV, `host_drain`, and 4 terminal-text prompts ("Continue? [y/n]", "Done", "Task complete", "Waiting for input") | Fixture with a fake host | 1.9 gate |
| M20-C4 | Completion requires explicit evidence `[MP]` | 0 `completed` records without a `verified: true` completion across M8-C9's 8 cases; 5 of 5 verified completions raise exactly one | Fixture | 1.9 gate |
| M20-C5 | Source and age rendered `[MP]` | 100% of status renders show source and age, and a status past expiry renders stale in 100% of 20 trials. Runs on the CLI at outline 1.9, and on the 1.9a app through M15-C5 and M16-C3 | CLI output check; UI snapshot test per app surface | 1.9 |
| M20-C6 | Display latency `[MP]` | p95 committed-event-to-display under 300 ms, n = 300 events, at 1 and 10 sessions. Phase 3 adds the master plan's 30-session point with M15 and M16 | Shared correlation IDs, monotonic clocks | 1.9; §5.2 |
| M20-C7 | No focus stealing `[MP]` | 100 records raised while typing in the terminal: 0 focus changes, 0 lost keystrokes. Runs on the 1.9a app through M15-C8 and M16-C6 | UI test | 1.9; master plan M20 |
| M20-C8 | Projection rebuilds | Rebuilding `attention` from events matches the live table row for row, over the M20-C2 fixtures, including the 60-raises-in-one-minute case (final `summary` and `raise_count` 60 match), and 10 `attention.raise_unapplied` events that change no row | Fixture | 1.9 |
| M20-C9 | Resubscribe is exactly once | A subscriber reconnecting from its cursor 100 times receives each `attention.*` event once | Fixture | 1.9; M4 eventing |
| M20-C10 | Nothing leaves the machine `[MP]` | Phase 1 build: 0 OS notification, mail, or Messages calls during the M20-C2 fixtures | Call audit with stubbed APIs | Master plan M20: "nothing leaves the machine until configured" |
| M20-C11 | Agents cannot acknowledge | 100% of 20 `op: "acknowledge"` requests from role `hook` refused with `E_ROLE_FORBIDDEN`, 0 records changed; 100% of 20 from `desktop` and `cli` accepted | Fixture | 1.9 |
| M20-C12 | Overrun or expiry loses no record | 20 forced overruns: the client resubscribes from `resume_after` and receives every `attention.*` event once. 20 expired cursors: each trial commits a raise of record A and a resolve of a different record B between the head subscribe and the state read; the client follows M4 section 7.5 at `12d6cc0`, treats each event as a signal to re-read its record, and ends holding exactly the `attention` table's open records. 40 of 40. The same expiry fixture run in read-then-subscribe order must fail (A missing), which shows it detects the gap | Fixture | 1.9; M4 eventing |
| M20-C13 | Host records have a snapshot | With 1 `host_unresponsive` and 3 `unmanaged` records open and 2 resolved, `attention.list` with `scope: "host"` returns exactly the 4 open ones, across pages at `limit: 2`, in 20 of 20 runs. A client recovering by M4 section 7.5 holds all 4 | Fixture | 1.9; D5-M16-3 |
| M20-C14 | One formatter | `formatStatus` renders rules 1 to 4 correctly for 100% of 60 fixture views: every runtime state, stale, activity unknown, `unverified`, and an unverified completion. A scan finds 0 other status formatters in `apps/` or the CLI | Unit fixture and source scan | 1.9, 1.10 |
| M20-C15 | One notification per record per channel (Phase 3, KAI-118) | `notification.claim` grants each (record, channel) once: 20 concurrent claims give 1 winner; a repeat after a kairosd restart is refused; 10 duplicate `attention.raised` deliveries, an app restart, and a second app show 1 banner. A debounced wait resolved before dispatch is not sent (`why: "cleared"`); a resolved completion still is | Fixture (`services/kairosd/test/notifications.test.mjs`, `apps/desktop/test/os-notifier.test.mjs`) | Outline 3.10 |
| M20-C16 | Walk-away delivery per channel matrix (Phase 3, KAI-118) | Each of the 4 event classes × email and iMessage, with the app closed: a class turned on sends exactly 1 message with the section 13.2 text, a class turned off sends 0, and every send leaves 1 `notification.delivered` receipt. A dispatcher restart catches up on raises from the last 10 minutes without sending any twice. 10 raises in one window send 3 and fold the rest into 1 | Fixture with stub SMTP and Messages senders; a manual run on the installed app for the OS banner and its click | Outline 3.10 |

### 10.1 Master plan gate map

| §1.1 F2 cell | Phase 1 refinement | Later |
|---|---|---|
| Completion with explicit evidence raises exactly one record | M20-C2, M20-C4 | |
| Blocked or waiting on a prompt raises exactly one record | M20-C2 | |
| Status shows in sidebar and panes always | M20-C5 on Phase 1 surfaces (CLI; app via M15-C5 and M16-C3) | Phase 3, M15 and M16 in full |
| Device delivery per per-event-class channel preferences | M20-C10 (defaults send nothing off the Mac), M20-C15, M20-C16 | Section 13.1 to 13.5 (KAI-118) |
| Closing a view never kills the agent; notifications never steal focus | M20-C7 | Phase 3 for panes |
| `claimed_outcome` separate from verified evidence | Section 7 rule 4, M20-C4 | |

Outline 1.9 gate "completion requires explicit evidence; terminal silence/exit alone never notifies" is M20-C3 and M20-C4.

## 11. Master plan trace

| Master plan text | Section here |
|---|---|
| M20 Purpose: completion notifications and the attention system | 1 |
| Terminology: no inbox; attention surfaces are sidebar and panes; device notifications are outward | 1, 7, 13 |
| Owns: attention projections | 2, 3 |
| Owns: unread/badged state | 2 (`acknowledged_at`) |
| Owns: per-channel dispatch with preferences | 13 |
| Attention events are semantic events with source and timestamp; surfaces are projections, not pollers | 3.5, 6, 7 rule 6 |
| Completion notifications key off the M8 completion contract | 3.1, M20-C4 |
| Blocked or waiting on an approval or prompt | 3.1 |
| Review surface shows `claimed_outcome` versus `validation_artifacts` | 7 rule 4 |
| Terminal silence or process exit alone never fires one | 3.3, M20-C3 |
| Never steal focus; clicking navigates | 7 rule 5, M20-C7 |
| Device delivery table and walk-away case | 13 |
| Delivery receipts; one notification per event per channel; floods coalesce | 3.4 rules 1 and 7 (in-app), 13 (device) |
| M4 eventing: P2 bounded queue plus snapshot recovery | 6, M20-C12 |
| P11 steps 1 and 2: ranked observation normalized into a semantic event | 5; [M8](m8-task-agent.md) section 8 |
| P11 step 3: completion arms only with contract fields | 3.1, M20-C4 |
| P11 step 4: in-app surfaces always; device channels per preference | 7; 13 |
| P11 step 5: source and age; stale as stale | 7 rules 1 and 2 |
| §5.2 Attention/status p95 under 300 ms | 8, M20-C6 |
| Outline 1.9 scope and gate | 3, 5, 7, 10 |

## 12. Open questions

| Question | Owner | Gate |
|---|---|---|
| Codex signals, mostly answered by KAI-026's draft ([M8](m8-task-agent.md) section 7.4): turn complete → `waiting_input`; `PermissionRequest` hook or app-server `WaitingOnApproval` → `waiting_approval`; app-server `SystemError` → `failed`. The app-server path waits for live test E5 | KAI-026, then the M8 manifest | Outline 1.6 |
| Should an attention raised from an uncorroborated hook (M8 section 8.3 rule 8) wait for corroboration? Assumption: no; it raises at once and renders `unverified` if corroboration never comes | Measured in 1.11 | Outline 1.11 |
| Notification channel configuration shape (master plan §9 row, carried; outline A3). **Answered (KAI-118, 2026-12-02):** flat `notify.*` keys in kairosd's settings file, section 13.3 | M20 full document | Phase 3 notification gate |

**Decided 2026-11-15 (the maintainer, recorded in KAI-021's decision batch).**

- **Q1 A.** A signal death raises no record (section 3.3). Revisit with outline 1.11 usage.
- **Q2 A.** Every turn end is `waiting_input` and raises a record, with the 10 s re-entry debounce (section 3.4 rule 4), as Focus Queue marks each `Stop` today. Since KAI-105 (2026-11-30), that record's summary says Idle, and a question's record says "Asked a question" (section 3.1).
- **HR-D5-1 A.** Outline 1.9a builds the app surfaces (section 7), which settles P-6.
- **P-7 approved.** `attention.list` (section 4).
- **Control arm, not final.** Q1, Q2, and M8's status design (M8 section 8) are the baseline arm for status-marker experiments, which KAI-028 proposes as AP-D5-6 (pending the maintainer). M20 adds no arm configuration until AP-D5-6 is approved.

## 13. Later-phase content

Sections 13.1 to 13.5 are built (KAI-118, 2026-12-02, MVP F2 and outline 3.10). The master plan's channel table makes native OS notifications, email, and iMessage MVP; only companion push is post-MVP.

### 13.1 Channels and who sends

| Channel | Sender | Runs when | Notes |
|---|---|---|---|
| This Mac (`os`) | The desktop app: the renderer claims, and M13's Rust core shows the banner through `tauri-plugin-notification` =2.8.1 ([M13](m13-desktop-shell.md) §9.6) | The app is open | No webview holds a plugin permission. A click shows and focuses the workbench, selects the agent's project, and opens the agent |
| Email (`email`) | kairosd's `NotificationDispatcher` | kairosd is running, with or without the app (the walk-away case) | SMTP on Node's own `net` and `tls`, no new package. Implicit TLS (465) or STARTTLS (587); a login is never sent in cleartext. The password is read per send from the macOS Keychain item "Kairos SMTP" for the configured login, the master plan's "OS secret broker", and never stored or logged |
| iMessage (`imessage`) | kairosd's `NotificationDispatcher` | kairosd is running on macOS | `/usr/bin/osascript` with a fixed script; the handle and text are argv, never script text. macOS asks once whether kairosd may control Messages |
| Companion push | Post-MVP | | The phone app's Settings › Notifications says email and iMessage reach the phone until then. APNs scoping is KAI-162 (the maintainer, 2026-12-06) |

### 13.2 Event classes and text

The four classes are completed (`completed`); blocked (`waiting_approval`, `blocked`, `failed`, and `waiting_input` with reason `question`); idle (`waiting_input` otherwise, KAI-105's split of the master plan's "blocked or waiting" class, so the user can mute every turn end); and requested (`requested`, `runtime_fault`). Text goes through M20-C14's `joinDisplayParts` and `formatCompletion` (`packages/domain/src/notifications.ts`), with no separator literal of its own:

- Title: the task title, then the agent's own title or CLI name when it differs; `Kairos` for a host record.
- Body: the state word (`needs approval`, `question`, `ready for review`, `blocked`, `error`, `failed`, `completed`), the record's own summary (or the verified completion's evidence text, rule 4), then the source. KAI-127: a notice goes out as its record is raised, so a turn end reads `ready for review`, and a provider error event reads `error`. The idle class's settings label reads "Ready for review: a turn ended"; its stored key stays `idle`.
- Email: the subject is the title plus the state word; the text adds the raise time and "Open Kairos on your Mac to answer." iMessage sends title and body on two lines, at most 600 characters.
- A flood folds into one message, `Kairos · N agents need you`.

### 13.3 Preferences

Flat keys in kairosd's `<support>/settings.json`, read and written through `settings.get` and `settings.update` (KSP `CoreSettings`): `notify.enabled` (master switch, default on); `notify.<class>.<channel>` for the classes × 3 channels (default on only for `os`, on every class but requested; the orchestrator class is KAI-154's, notice is KAI-156's, section 13.6); and `notify.email.{to, from, host, port, security, user}`, `notify.imessage.to` (default null). A channel whose address is unset never sends, whatever its toggles say: nothing leaves the machine until configured (M20-C10). The desktop's Settings › Notifications edits them; the phone's Settings shows the same classes and points to the Mac.

### 13.4 Exactly one per record per channel

`notification.claim { attention_id, channel }` (Mutation; desktop and cli) appends `notification.dispatched` (aggregate `attention`) the first time and answers `claimed: false` after that, across restarts, because the single storage writer checks and appends in one transaction. A sender sends only on a winning claim. A debounced wait (`waiting_input`, `waiting_approval`, `blocked`) that resolved before its claim is not sent (`why: "cleared"`); a completion or failure still is. The `attention` projection ignores both new events, so M20-C8 still holds. `notification.report { outcome: shown | sent | failed, detail? }` appends `notification.delivered` once per claim: the master plan's delivery receipt. A failed send is reported, not retried, so a broken channel never repeats a message.

### 13.5 Floods

Each sender sends at most 3 messages per channel in a 10 s window and folds the rest into one summary at the window's end (`FloodGate`). Every folded record still gets its receipt.
### 13.6 Notices (`kairos notify`, KAI-156)

A notice is a message an agent or a script sends the user with `kairos notify` ([usage-cli.md](../usage-cli.md#notify)). It is an attention record so it reaches every surface and channel the rest of this module serves, without a second delivery path.

- **Record.** Kind `requested`, reason `notify` (`NOTICE_REASON`), channel `ksp:attention.notify`, and `notice: { title, body, file }` on the record (column `notice_json`, migration `attention-notice`; null on every other record, so existing rows, writers, and old clients are unchanged and an old client reads a notice as an ordinary attention request). The summary is `title: body`, truncated to section 8's 200 characters. Each notice has its own dedupe key (`notice:<id>`), so every notice is a new record and one `attention.raised`, never an update of an open one.
- **Scope.** From an agent's report token (role `hook`) kairosd takes `agent_id` and `session_id` from the token's binding, never the body; the task must be the agent's own (the CLI defaults `--task` to it, KAI-155), and the record is agent-scoped. From `desktop` or `cli` the record is **task-scoped**: `scope: "task"`, a `task_id`, no agent. `task.get` lists open task-scoped records after the agents' own. `runtime_id` is null and `supersedeEarlierGenerations` skips notices, so a resume or relaunch never closes one; acknowledging resolves it (section 4, `ACK_RESOLVES` has `requested`).
- **File.** The CLI reads the `.md` file and sends its UTF-8 text (at most 196,608 bytes, one KSP control frame). kairosd writes it, before the commit and after the replay check (`receipted` effect), to `<support>/tasks/<KEY>/notices/<command_id>/<name>`, and the record keeps `{ name, path, bytes, sha256, source_path }` with `path` relative to the task folder (file root `task`). kairosd never opens the caller's path: under launchd it may lack the caller's folder access, and an agent's sandbox stays its own. `attention.notice_file { attention_id }` (Query; desktop, cli, remote at observe) returns the stored copy's text, null when it is gone or its hash no longer matches.
- **Class.** Device delivery classifies a notice as its own class `notice` ("Notices sent with kairos notify"), default on for This Mac and off for email and iMessage, so a notice shows a banner on a default install while ordinary `requested` records stay quiet. Text (`noticeText`): the banner title and email subject are the notice title; the body is the notice body, else `Attached: <name>`, else the task and agent; the email adds the task, the sender, and the attached file's name. The state word is `notice` and the tone `review` while unread. A notice raised on the observation channel `kairosd:quiet` (KAI-240: undelivered messages, [M8](m8-task-agent.md) section 3.7) fires on no device channel and shows in the app only. The QChat orchestrator never handles a notice (`watchReason` null).
- **Secrets (KAI-155).** Section 3.5's rule covers notices: kairosd runs `title` and `body` through M7's `redactSecrets` before it stores the record, so the summary, the banner, email, and iMessage carry `[REDACTED:<rule>]` instead. The CLI also removes its own report token, whose plain text kairosd never holds. The receipt's input hash keeps the sent text, so a retry still replays. The attached file is stored as sent; it stays on the Mac.
- **Surfaces.** The task card (Mac and phone) lists open notices with title, body, sender, **Open <name>**, and **Dismiss**; the Mac opens the file in the workbench, the phone reads it with `attention.notice_file`. A clicked Mac banner opens the attached file. The paired-browser phone page shows the title, body, and file name.

- **Sidebar badges and agent pane status (Phase 3).** Phase 1 parts are in M15 and M16 (outline 1.9a). In Phase 3, M16 and M15 render section 7's rules at 30 sessions with no polling storm.
- **Remote devices (Phase 4).** Notifications and approvals through M12.
- **Report inclusion (Phase 4).** M11's user reports summarize attention events.
