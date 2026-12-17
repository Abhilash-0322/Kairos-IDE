# Black-box gate spec: launch pipeline (1.7) and CLI receipts (1.10)

KAI-046 check 4, written before those lanes build on kairosd. Each gate is stated
as an observable procedure and a pass condition, never as an implementation note, so
it cannot be reinterpreted after the fact. Every row names the test that pins it;
the launch/receipt procedures in `launch-gates.test.mjs` run over KSP against a
real kairosd with the scripted fake PTY host in `fixtures/gate-host.mjs`. The CLI
presentation promises below use actual CLI subprocesses against the real daemon
and native Rust host, with a scripted provider. Host-owned mutation logs, SQL
receipts and provider birth records establish their no-extra-effect assertions.

- 1.7 (agent launch pipeline P1, master plan M9) gate source: development plan
  outline line 91 and master plan P1 failure rule — "any ambiguous spawn state
  reconciles on restart and never creates a duplicate agent; a failed launch leaves
  a visible failed session with remediation, never a blank terminal".
- 1.10 (CLI receipts surface) gate source: outline line 103 and M4 section 7.3 —
  "retried commands replay receipts, never duplicate effects".

## Gates pinned by live tests today

| Gate | Procedure | Pass condition | Pinned by |
| --- | --- | --- | --- |
| G-1.7-a ambiguous spawn | Host records the spawn but its answer never arrives; the client retries with the same `command_id` and body | First answer is `E_HOST_LOST` (retryable, message names the no-duplicate rule); the retry finishes the original intent and returns its success receipt; `session.list` shows exactly one record, `running`; the host log shows exactly one `pty.spawn` | `launch-gates.test.mjs` G-1.7-a |
| G-1.7-b failed launch | Host answers `E_SPAWN_FAILED` | The caller gets the failure; `session.list` shows one record, state `failed`, with non-empty remediation; a retry with the same `command_id` replays the failure receipt and spawns nothing; only an explicit new `command_id` starts a new attempt (its own visible failed record) | G-1.7-b |
| G-1.7-c restart mid-ambiguity | Coordinator and host die while the intent is open; coordinator restarts | The restart reconciles to exactly one visible outcome (here: `failed` with remediation "never reached a PTY host"), never re-spawns; the retry replays the reconciled receipt; host log shows one spawn total across the restart | G-1.7-c |
| G-1.10-a create replay | Retry a settled `session.create`; then reuse its `command_id` with a different body | The retry returns the stored receipt byte for byte and spawns nothing; the conflicting reuse is `E_IDEMPOTENCY_CONFLICT` (not retryable) refused before any work, and still nothing spawned | G-1.10-a |
| G-1.10-b terminate/resume replay | Terminate, wait for the exit report, resume; retry each command | Each retry returns the original receipt; the host log shows one terminate and one spawn per runtime epoch — a retried resume never starts a second runtime | G-1.10-b |

## Spec rows that bind the 1.10 CLI lane

These unchanged observable promises run inside the single `launch usage actual:`
case in `services/kairosd/test/launch-usage-seam.test.mjs`. It launches the actual
CLI against a real kairosd and native Rust host, and retains the original 60,000 ms
bound. The full native gate must execute the named case with zero skips. Public
quick deliberately omits the native host and cannot accept these promises.
The former three empty skipped markers have no separate assertion body to retain.

- G-1.10-c: when the daemon answers with a replayed receipt, the CLI prints it as a
  replay of the original command (not as a new effect) and exits 0.
- G-1.10-d: on `E_IDEMPOTENCY_CONFLICT` the CLI exits non-zero and names the original
  command's receipt; nothing is retried implicitly.
- G-1.10-e: a failed session renders with its remediation verbatim; the CLI never
  prints a blank line for a failed launch.

The real workflow binds replay to `cli.assertions.text_replay`, changed-body and
changed-type conflicts to `conflict_body` and `conflict_type`, and the real failed
session's verbatim remediation to `failed_session_text` in its durable proof.
The strict fake-KSP CLI tests remain component evidence. They do not substitute
for these real-daemon assertions or the original launch/receipt procedures.

## Loose readings these gates exist to block

- "Ambiguous means retry": an automatic retry with a fresh `command_id` after a lost
  answer creates a duplicate agent. Retries reuse the original `command_id`; only a
  person starts a new one.
- "Failed launch means no session": the failed record must be visible with
  remediation. A launch that leaves nothing for the user to see fails G-1.7-b.
- "Receipts are a cache hint": receipts are the command's stored outcome. Replaying
  one must never repeat the action, and a conflicting `command_id` reuse is an
  error before any work, not a warning after it.
