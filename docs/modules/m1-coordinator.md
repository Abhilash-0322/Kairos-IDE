# M1: Coordinator daemon (`kairosd`)

**Status:** Phase 0 contract, draft 2026-11-06 (KAI-005). No Kairos code exists. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Proposals live in the [amendment register](phase-0-amendment-proposals.md).

**Consumers.** KAI-006 reads sections 3 to 7. KAI-010 builds its minimal `kairosd` from sections 3 to 8. Spike daemon code may be discarded; these contracts stay.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS, and Windows and Linux move to unscheduled Phase P. This contract still covers every OS, because the master plan's platform-seam rule lets work be tested on macOS only but forbids assuming it. Anything labeled `Phase P` with an outline item is not tested in Phase 0. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Decisions (the maintainer, 2026-11-06).** D1: the terminal-state model lives in `kairos-term`, a separate process the PTY host owns and supervises; AP-01 carries the master plan change. D2: the daemons run on standalone Node 24.22.2, and the PTY host is its own service unit.

## 1. Purpose

`kairosd` is the single authoritative process for domain state, lifecycle, and coordination. A coordinator crash or upgrade must spare live agents, because they belong to the PTY host.

Phase 0 needs only its service lifecycle: startup order, singleton lock, PTY host supervision, and adoption after restart. Domain services are later-phase content, listed in section 13.

## 2. Owned state

| State | Phase 0 location | Phase 1 and later |
|---|---|---|
| Singleton lock | `<support>/run/kairosd.lock` | Same |
| Controller epoch | `<support>/run/coordinator.epoch` | Same |
| Install identity | `<support>/run/install.id` | Same |
| KSP token and host token | `<support>/run/ksp.token`, `<support>/run/pty.token` | Same |
| KSP endpoint | Section 4 | Same |
| Session records | `<support>/run/spike-sessions.json`, atomic replace | `sessions` table, M5 |
| Host link state | Memory | Same |
| Domain services, database worker, journal, backup, analytics | Not built in Phase 0 | Section 13 |

The terminal state worker named in the master plan moves to `kairos-term`, a child of the PTY host (decided, D1). AP-01 carries the master plan change.

`<support>` is defined in [M13](m13-desktop-shell.md) section 5. Every file above is `0600`, or current-user ACL on Windows. Its directory is `0700`.

`spike-sessions.json` is a Phase 0 stand-in, because KAI-010 excludes the SQLite schema. Each session record holds `session_id`, `runtime_epoch`, `state`, the spawn spec (`argv`, `cwd`, dimensions, and `env` names — never values, because master plan §2.2 keeps secrets out of files Kairos writes), the opaque `task_id` and `agent_id` from `session.create`, a spike-only `resume_argv` from `session.create`, and a receipts map keyed by `command_id` holding each command's type and result. Phase 2 moves all of this to M5 tables.

## 3. Singleton lock and controller epoch

**Requirement.** Exactly one `kairosd` per user runs at once. A crash must release the lock with no staleness logic.

**Mechanism.** Node has no `flock` (tested: `fs.flock` is undefined). So `kairosd` holds an exclusive SQLite lock on a dedicated file, using better-sqlite3 13.0.3, which it already bundles:

```ts
const lock = new Database(`${support}/run/kairosd.lock`, { timeout: 0 })
lock.pragma("locking_mode=EXCLUSIVE")
lock.exec("BEGIN EXCLUSIVE")   // held for the life of the process
```

**Why this file and this mechanism.**

1. The OS releases the lock when the process dies, so no PID check or heartbeat exists.
2. It costs no wakeups, unlike a timestamped lock.
3. One code path covers all three OS families, through SQLite's own `fcntl` and `LockFileEx` locking.
4. It is a separate file from `kairos.db`, because backup and restore replace that one.

**Rules.**

- Only this code opens the file. On POSIX, closing any descriptor to it would drop the lock.
- `SQLITE_BUSY` means another instance runs. `kairosd` logs it and exits `20`.
- The file sits on local disk, under the rule that keeps the database off network shares.

**Evidence.** Tested on macOS only: a second process got `SQLITE_BUSY` at once, and takeover after `SIGKILL` of the holder took 0.05 s. **Not tested on Windows or Linux.** M1-C5 proves macOS under a real service, and `Phase P: P.5` repeats it on both.

**Controller epoch.** Directly after locking, `kairosd` reads `coordinator.epoch`, adds 1, and replaces the file atomically. A missing file reads as 0. This value is M4's daemon epoch and M2's `controller_epoch`. See [M2](m2-pty-host.md) section 5.2 for fencing.

## 4. Endpoints and access control

### 4.1 Endpoints

| OS | KSP endpoint | Directory rule |
|---|---|---|
| macOS | `<support>/run/ksp.sock` | `0700`, owned by the user, not a symlink |
| Linux | `$XDG_RUNTIME_DIR/kairos/ksp.sock`, or `<support>/run/ksp.sock` when that variable is unset | Same |
| Windows | `\\.\pipe\kairos-ksp-<install_id>` | Section 4.3 |

The PTY host endpoint in [M2](m2-pty-host.md) section 3 follows the same rule. A socket path over 100 bytes refuses start with exit `21`.

`install_id` is 128 random bits, hex encoded, created on first run. Putting it in the pipe name stops another user from pre-creating the pipe by guessing its name.

### 4.2 Unix

Verifying endpoint ownership means:

1. `lstat` the directory. It must be owned by the current user, be mode `0700`, and not be a symlink. Otherwise exit `21`.
2. An existing socket here is stale, because this process holds the singleton lock. `kairosd` unlinks it, binds, and sets mode `0600`.

The kernel refuses another user at connect, because that user cannot traverse the directory. Node exposes no peer credentials, so none are checked. AP-12 aligns §2.2 with this.

### 4.3 Windows `Phase P: P.5`

Node's `net` module cannot satisfy §2.2 here. libuv calls `CreateNamedPipeW` with a NULL security descriptor and no `PIPE_REJECT_REMOTE_CLIENTS`, and Node offers no way to change that (source read 2026-11-06). Microsoft documents the default descriptor as granting read access to Everyone (**not tested on Windows**).

This section therefore fixes the required outcome, not the mechanism.

| ID | Required outcome | How it is verified |
|---|---|---|
| W1 | The pipe's DACL grants access to the current user's SID only | A second process reads the DACL back |
| W2 | A second OS user is refused, including a read-only open | Connect attempts from a second account |
| W3 | Remote clients are rejected | `PIPE_REJECT_REMOTE_CLIENTS` observed, or a remote open refused |
| W4 | The same-user client without a token is refused | M1-C9 |

**Mechanism order for P.5.** Try these in turn and take the first that passes W1 to W4:

1. A small N-API addon, `packages/win-pipe`, that creates the pipe with an explicit security descriptor and hands it to the event loop.
2. A native call that replaces the DACL directly after `listen`. libuv already opens pipes with `WRITE_DAC`, but it exposes no handle.

If neither passes, P.5's gate fails and the maintainer decides. It is never a silent weakening. Until W1 passes, the default DACL and the token are the only barriers on Windows, and any Windows build must say so.

### 4.4 Tokens

`ksp.token` and `pty.token` are each 256 random bits, hex encoded. `kairosd` creates them on first run. Clients present them in `hello`. Comparison is constant time. A failure returns `E_AUTH` and closes the connection, with no detail about which part failed.

As §2.2 states, this protects against other users and web content. It does not confine a hostile process already running as this user. That claim stays out of the product.

## 5. Startup and shutdown

### 5.1 Startup order

The order is ratified. Each step finishes before the next begins, and a trace records it (M1-C10).

| # | Step | Phase 0 spike | Failure |
|---|---|---|---|
| 1 | Acquire the singleton lock | Yes | Exit `20` |
| 2 | Increment the controller epoch | Yes | Exit `22` |
| 3 | Verify endpoint ownership, bind KSP in `recovering` state | Yes | Exit `21` |
| 4 | Open databases with integrity and migration checks | Load `spike-sessions.json` | Exit `22`, data preserved |
| 5 | Read incomplete operation journal entries | No | Phase 1 for launch kinds (outline 1.7); every other kind at outline 2.5 |
| 6 | Connect to the PTY host and adopt sessions (section 7) | Yes | Continue with host link `absent` |
| 7 | Reconcile worktrees, processes, and sessions; mark unrecoverable sessions `orphaned` with remediation | Sessions only | Continue |
| 8 | Resume watchers | No | Phase 1 |
| 9 | Publish a recovery summary; move to `ready` | Yes | Continue |
| 10 | Run deferred indexing and cleanup at low priority | No | Phase 1 |

**In `recovering`,** `kairosd` answers `hello` and read requests, and refuses mutations with `E_NOT_READY`. A UI connecting during recovery therefore shows progress instead of hanging.

**Exit codes.** `0` clean stop. `20` already running. `21` endpoint unsafe. `22` data error. `70` internal error.

### 5.2 Shutdown

On service stop, `kairosd` refuses new requests, closes KSP clients, closes the host connection, and exits `0`. It sends the host nothing that affects sessions.

Quitting the desktop app sends `kairosd` nothing. `kairosd` runs with no clients attached.

### 5.3 Why stopping this unit spares the host

| Hazard | Default behavior | Closed by |
|---|---|---|
| launchd kills a dead job's process group | Would kill a child host | The host is its own LaunchAgent, in its own job |
| systemd `KillMode=control-group` kills the whole cgroup | Would kill a child host | The host is its own unit, in its own cgroup |
| Ending a scheduled task or a kill-on-close job | Would kill a child host | The host is its own task. The Task Scheduler service starts it, so it inherits no job object from any app process. |

Unit definitions are in [M13](m13-desktop-shell.md) section 6. KAI-010 SC10 shows the naive launchd setup failing first, then this design passing. `Phase P: P.5` does the same for systemd and Task Scheduler.

### 5.4 Crash-loop bound on macOS

launchd offers `ThrottleInterval` but no restart limit, and the unit's `KeepAlive` is `{ SuccessfulExit: false }`, so a crashing `kairosd` would relaunch indefinitely and raise the controller epoch each time. `kairosd` therefore bounds itself.

1. `<support>/run/kairosd.crash-count` records unclean starts: a start whose previous run left no clean-stop marker.
2. A start more than 10 minutes after the last crash resets the count.
3. At 5 unclean starts within 10 minutes, `kairosd` logs the fault, preserves its data, and exits `0`. Because the exit is clean, launchd does not relaunch the job. The app reports the coordinator as faulted on its next connect.

Linux and Windows restart limits come from the service manager ([M13](m13-desktop-shell.md) section 6), so this mechanism is macOS-only.

## 6. PTY host supervision

The coordinator supervises the host. It never owns the host's lifetime.

### 6.1 Host link states

| State | Meaning | Coordinator does |
|---|---|---|
| `absent` | Connection refused; no host runs | Nothing yet. A host starts on demand. |
| `starting` | Service manager asked to start one | Waits up to 5,000 ms for `host.welcome` |
| `attached` | Handshake done, pings answered | Normal operation |
| `readonly` | Host's protocol major differs | Lists sessions, refuses mutations, offers a drain |
| `draining` | An approved `host.drain` is running | Waits for the host to end its sessions and exit |
| `reconnecting` | Connection dropped | Retries every 250 ms for 5,000 ms |
| `unresponsive` | Three pings missed on a live connection | Raises attention, offers a drain, keeps pinging |
| `lost` | Reconnect failed, or a different `host_instance_id` answered | Applies section 7 row 3 to every running session |

Transitions:

1. `absent` to `starting`: a `session.create` or `session.resume` needs a host.
2. `starting` to `attached`: welcome received with a matching major. To `readonly`: the host's protocol major differs. To `absent`: timeout, reported as `E_HOST_LOST`.
3. `attached`, `readonly`, or `unresponsive` to `reconnecting`: connection closed.
4. `reconnecting` to `attached`: same `host_instance_id` with a matching major. To `readonly`: same host, major mismatch. To `lost`: reconnect failed, or a different `host_instance_id` answered.
5. `attached` to `unresponsive`: three missed pings. Back to `attached` on any pong.
6. `attached`, `readonly`, or `unresponsive` to `draining`: the user approves a drain and `kairosd` sends `host.drain`.
7. `draining` to `absent`: the host exits `0` after the last session ends. Sessions ended with `reason: "host_drain"`, never `orphaned`.
8. `lost` to `absent`: once every affected session is marked.

### 6.2 Rules

- **Start on demand.** The host starts only when a session needs it. At login only `kairosd` starts, so an idle install holds no host process.
- **Start through the service manager.** macOS `launchctl kickstart gui/<uid>/<label>`. Linux `systemctl --user start kairos-pty.service`. Windows `schtasks /run /tn \Kairos\kairos-pty`. In the Linux fallback, a detached spawn with `setsid`. Phase 0 uses only the macOS path.
- **Never restart with live sessions.** `kairosd` starts a host only when none is reachable, which means no live sessions exist. It never stops or kills a reachable host, even an unresponsive one, without a user-approved `host.drain`.
- **Sleep and wake.** Missed pings around sleep clear on the next pong. They trigger no action beyond the attention state.

### 6.3 Approved drain

1. The user approves a drain, which yields an `approval_id`. In the spike this is a CLI flag. For an install, pressing **Drain now** in Settings › Updates (KAI-195, `install.drain`) is the approval: the drain job pauses every agent, then suspends sessions and stops the host before installing.
2. `kairosd` sends `host.drain` with that ID and a grace period.
3. Sessions end with `reason: "host_drain"`. Records stay, and explicit resume stays available.
4. The host exits `0`. The link moves from `draining` to `absent`.

### 6.4 Upgrade

1. A new version is staged side by side under `<support>/runtime/<version>/` ([M13](m13-desktop-shell.md) section 7).
2. Activation runs at the next `kairosd` unit restart after staging completes, never mid-session: the app rewrites the coordinator unit to the new folder and restarts that unit only.
3. The new `kairosd` connects to the old host. A same-major host is adopted normally.
4. A different major leaves the link `readonly` and offers a drain.
5. The host unit is rewritten only when the link is `absent`. A running host binary is never replaced.

## 7. Adoption after restart

Adoption is by identity. The key is `session_id` and `runtime_epoch` from the live host's `session.list`. PID is never compared.

The table is total: every durable record against every host report. `spawning`, `terminating`, and `exiting` refuse `lease.set` ([M2](m2-pty-host.md) section 6), so the lease is raised only when the host reports `running`. On a `readonly` link, adoption lists sessions and sends nothing else.

| # | Durable record | Host reports | Action | Resulting state |
|---|---|---|---|---|
| 1 | `running`, same key | `running` | Adopt; raise `lease_gen` | Unchanged |
| 2 | `running`, same key | `spawning`, `terminating`, or `exiting` | Adopt; no `lease.set` | Unchanged |
| 3 | `running`, same key | `exited` | Record the exit; `session.release` | `exited` |
| 4 | `running`, same key | `failed` | Record the failure; `session.release` | `failed` |
| 5 | `running`, epoch E | `running`, epoch other than E | Refuse adoption; send no commands; raise attention | `orphaned` |
| 6 | `running` | Absent, or host link `lost` | Mark lost; offer explicit provider resume; never respawn | `orphaned` |
| 7 | `terminating`, same key | `running` or `spawning` | Re-send `pty.terminate`, which is idempotent | `terminating` |
| 8 | `terminating`, same key | `terminating` or `exiting` | Adopt; await the exit | `terminating` |
| 9 | `terminating`, same key | `exited` or `failed` | As rows 3 and 4 | `exited` or `failed` |
| 10 | `terminating` | Absent, or host link `lost` | As row 6 | `orphaned` |
| 11 | `exited`, `failed`, or `orphaned` | Any | Nothing to adopt; raise attention if the host still reports the session live | Unchanged |
| 12 | Absent | Any | Do not adopt; raise attention; never terminate automatically | `unmanaged` |
| 13 | Create intent, no result | Same key, any state | Adopt; finish the intent with the host's reported outcome | Host's state |
| 14 | Create intent, no result | Absent | The spawn never landed, or it died. Mark failed with remediation. Never retry automatically. | `failed` |
| 15 | Resume intent, epoch E+1, no result | Same key at E+1, any state | Adopt; finish the intent. This row, not row 5, covers the intent's own epoch. | Host's state |
| 16 | Resume intent, epoch E+1, no result | Absent at E+1 | As row 14 | `failed` |

Rows 13 to 16 are how an ambiguous spawn or resume avoids a duplicate agent. They rely on `pty.spawn` being idempotent by key.

An exit recorded in row 3 establishes that the process ended and nothing more. Completion still needs the evidence M8 requires.

**After adoption,** `kairosd` subscribes only to sessions with attached clients, because a client rejoins through `session.attach`. The host keeps every stream's ring and model regardless.

**Explicit resume** (`session.resume`) spawns the record's spike-only `resume_argv` under the same `session_id` at `runtime_epoch + 1`, with the same recorded `task_id` and `agent_id`. It works only when the earlier runtime is not live. It never replays commands, and the record states the outcome. Phase 0 proves the resume contract through `resume_argv`; the live Codex resume lands with the Phase 1 provider adapter (outline 1.6).

## 8. KSP endpoints (Phase 0 subset)

KSP uses the frames and envelopes of [M2](m2-pty-host.md) section 4 exactly. Message schemas live in `packages/ksp/schema/ksp/v1/`. The M4 document, when written, owns the full surface. The rows below are the Phase 0 subset from M4's Identity, Sessions, and Terminal groups, which KAI-010 implements.

`SnapshotMeta` is defined in [M3](m3-terminal-state.md) section 6. `Key` and `Dims` are as in M2.

```ts
type SessionView = Key & Dims & {
  state: "starting"|"running"|"terminating"|"exited"|"failed"|"orphaned"|"unmanaged",
  head_seq: number | null, fidelity: "declared" | "gap" | "none",
  lease_gen: number | null, exit: Exit | null, remediation: string | null
}
type KspLimits = { max_control_body: number, max_binary_body: number,
                   client_window: number, max_requests_in_flight: number,
                   max_list_limit: number, max_subscriptions: number,
                   max_input_payload: number }
type HostLink = "absent"|"starting"|"attached"|"readonly"|"reconnecting"
              | "unresponsive"|"draining"|"lost"   // the section 6.1 state
```

| Endpoint | Kind | Request body | Response body | Errors |
|---|---|---|---|---|
| `hello` | req | `{ protocol, token, role: "desktop"\|"cli"\|"hook", capabilities: string[], client: { name, version } }` | `{ protocol, daemon_epoch, daemon_state: "recovering"\|"ready", capabilities, limits: KspLimits, host_link: HostLink }` | `E_AUTH`, `E_PROTOCOL_MAJOR` |
| `session.list` | req | `{}` | `{ sessions: SessionView[] }` | |
| `session.create` | req | `Dims & { command_id, argv, cwd, env, task_id, agent_id, resume_argv }` | `Key & { created: boolean }` | `E_NOT_READY`, `E_HOST_LOST`, `E_SPAWN_FAILED` |
| `session.attach` | req | `Key & { after_seq: number \| null, view_id }` | `{ mode: "tail"\|"snapshot", snapshot: SnapshotMeta \| null, first_seq, dims, lease_gen, state }` | `E_SESSION_UNKNOWN`, `E_STALE_EPOCH`, `E_MODEL_UNAVAILABLE`, `E_SNAPSHOT_UNFAITHFUL` |
| `session.terminate` | req | `Key & { command_id, grace_ms }` | `{ state }` | `E_SESSION_UNKNOWN`, `E_STALE_EPOCH` |
| `session.resume` | req | `{ command_id, session_id }` | `Key` | `E_RESUME_NOT_AVAILABLE`, `E_HOST_LOST` |
| `terminal.input` | binary `input` frame | `Key`, `input_seq`, `lease_gen`, bytes | `terminal.input_ack` evt | `E_LEASE_FENCED`, `E_INPUT_WINDOW` |
| `terminal.resize` | req | `Key & Dims & { lease_gen }` | `{ seq }` | `E_LEASE_FENCED` |
| `terminal.snapshot` | req | `Key & { max_bytes }` | `{ snapshot: SnapshotMeta }`, then chunks | As `session.attach` |
| `terminal.ack` | evt | `Key & { view_id, through_seq }` | None | |
| `lease.acquire` | req | `Key & { view_id, takeover: boolean }` | `{ lease_gen }` | `E_LEASE_HELD` |

**Events to clients.**

| Event | Body |
|---|---|
| `output` frame | Binary; `position` is `seq` ([M2](m2-pty-host.md) section 4.3) |
| `snapshot_chunk` frame | Binary; `position` is the chunk index from 0 |
| `terminal.input_ack` | `Key & { through_input_seq: number, error?: string }`, client-scoped `input_seq` |
| `terminal.resized` | `Key & Dims & { seq: number }` |
| `terminal.exit` | `Key & { seq: number, exit: Exit }` |
| `terminal.resync` | `Key & { lost_from_seq: number, lost_through_seq: number, head_seq: number }` |
| `session.state` | `SessionView`, on each state or fidelity change |
| `daemon.state` | `{ state: "recovering" \| "ready" }` |

**State vocabulary.** Host states map to KSP states, and KSP states to M8's runtime states, as follows. M8's `created`, `waiting_input`, `waiting_approval`, `blocked`, and `sleeping` are domain states the coordinator derives in Phase 1; Phase 0 KSP does not surface them, and M8's list needs no new entry.

| Host ([M2](m2-pty-host.md) section 6) | KSP `SessionView.state` | M8 runtime state |
|---|---|---|
| `spawning` | `starting` | `starting` |
| `running` | `running` | `running`; M8 refines it into `waiting_input`, `waiting_approval`, `blocked`, `sleeping` |
| `terminating`, `exiting` | `terminating` | Transitional; resolves as the `exited` row does: `cancelled`, `failed`, `sleeping`, or `completed` (only from a verified completion record), per [M8](m8-task-agent.md) §6.2 |
| `exited` | `exited` | Per [M8](m8-task-agent.md) §6.2 rows 10 to 13: `cancelled` after terminate, `failed` after a signal death, otherwise `sleeping`; `completed` only from a verified completion record |
| `failed` | `failed` | `failed` |
| No host row; the host is gone or never knew the session | `orphaned` | No mapping in Phase 0; M8 owns the final word in Phase 1 |
| No durable record; the host reports it | `unmanaged` | No mapping in Phase 0 |

**Rules.**

- `task_id` and `agent_id` are opaque strings `kairosd` records without interpretation; `resume_argv` is spike-only. All three live in `spike-sessions.json` (section 2).
- `session.create`, `session.terminate`, and `session.resume` are idempotent by `command_id`. A retry returns the original result from the record's receipts map. Phase 0 keeps receipts in `spike-sessions.json`; Phase 2 moves them to `command_receipts`.
- A major mismatch keeps the connection read-only and returns upgrade guidance in `E_PROTOCOL_MAJOR`.
- One snapshot may be in flight per session on a KSP connection, as on the host link. `kairosd` serializes concurrent attaches to one session.
- Each client's `input_seq` is per connection. `kairosd` maps it to the host's `input_seq`.
- `client_window` is 2 MiB per view. A view more than that behind its last `terminal.ack` gets `terminal.resync` and must attach again. An agent is never stalled for a viewer.
- `lease.acquire` is last-acquirer-wins in Phase 0. The holder is one (KSP connection, `view_id`) pair, and a connection holds at most one lease per session. An acquire raises `lease_gen` by 1 only when the holder changes, and sends it to the host with `lease.set`; the holder's own re-acquire is idempotent and returns the same `lease_gen`. `E_LEASE_HELD` is returned only when a different holder holds the lease on a live connection, and `takeover: true` overrides it. `kairosd` accepts `terminal.input` and `terminal.resize` only from the holder's connection at the current `lease_gen`; anything else gets `E_LEASE_FENCED`. A lease ends when its holder's connection closes, and nothing is accepted until the next acquire; v1 has no `lease.release`, so closing the connection is the release. A `kairosd` restart releases every lease, and adoption raises `lease_gen` (section 7 row 1). Audit and policy land in outline 2.6. (KAI-012 as M1 integrator, 2026-11-15, mirroring [M4](m4-ksp.md) section 6.4, on `main` at `a0c3cec`; master plan line 683, "short, fenced".)

**Errors.** KSP reuses the [M2](m2-pty-host.md) section 12 codes and adds these.

| Code | Retryable | Meaning |
|---|---|---|
| `E_NOT_READY` | Yes | `kairosd` is `recovering`; reads work, mutations do not |
| `E_HOST_LOST` | Yes, except No when `details.host_error` is `E_AUTH` | No PTY host could be reached or started. When a running host refused kairosd's hello with `E_AUTH`, `details.host_error` is `E_AUTH` and `retryable` is false: retrying cannot fix a token mismatch; restart the host or restore `pty.token`. |
| `E_RESUME_NOT_AVAILABLE` | No | Earlier runtime is still live, or no resumable record exists |
| `E_LEASE_HELD` | Yes | Another view holds the lease and `takeover` was false |

The attach sequence is in [M3](m3-terminal-state.md) section 9.

## 9. Failure behavior

| Failure | Behavior | Evidence required |
|---|---|---|
| Coordinator crash | The service manager restarts it. Section 5.1 runs, then section 7 adopts. Agents keep running. | M1-C3 |
| Coordinator upgrade | Section 6.4. Agents keep running. | M1-C8 |
| Crash loop | macOS: section 5.4's counter stops the loop, and the app reports the coordinator faulted. Linux and Windows: restart limits from [M13](m13-desktop-shell.md) section 6 apply. Agents keep running in every case. | M1-C3, M1-C18 |
| Host crash | Link moves to `lost`. Sessions become `orphaned`. No automatic restart. | M1-C7 |
| Host hung | Link moves to `unresponsive`. Attention raised. A drain is offered. | M1-C7 |
| Corrupt session records | Exit `22`, with the file preserved. Sessions keep running in the host. | Fault test in `conformance/survival/` |
| A command retried after a crash | Replays its receipt. Never a second effect. | M1-C12 |

`kairosd` never replays commands automatically.

## 10. Success criteria

Every criterion runs in `conformance/survival/` on macOS, through a real LaunchAgent, unless labeled. KAI-010's kill matrix implements them. Every macOS row repeats at `Phase P: P.5`.

| ID | Criterion | Threshold | Method | Task SC |
|---|---|---|---|---|
| M1-C1 | Services run per user from the versioned folder | Installs with no admin on macOS; every daemon's executable path is under `<support>/runtime/<version>/` | Process inspection after a real service start | KAI-010 SC7 |
| M1-C2 | UI exit spares agents | Every UI event row: agent PID and `runtime_epoch` unchanged; heartbeat counter gap at or under 1 s | Kill matrix, 64 KiB per 100 ms heartbeat | KAI-010 SC1, SC2 |
| M1-C3 | Coordinator death spares agents | 100 kills under flood: zero agent deaths, zero duplicate sessions, zero silent gaps | Kill matrix | KAI-010 SC1, SC3 |
| M1-C4 | Stopping the coordinator's job spares the host | Host PID unchanged after launchd stop; the naive setup shown failing first. `Phase P: P.5`: systemd stop and task end. | Hazard tests | KAI-010 SC10 |
| M1-C5 | Singleton holds | Second `kairosd` exits `20` within 1 s; a stale lock clears within 5 s of a crash | Process test | KAI-010 SC7 |
| M1-C6 | Adoption is by identity | Stale epochs refused in 100% of 1,000 injected trials; a simulated PID reuse changes nothing | Fault injection | KAI-010 SC4 |
| M1-C7 | Host death is honest | Records survive; sessions show `orphaned` with remediation; no host restart without a drain; a side-effect counter shows zero replays | Kill matrix | KAI-010 SC5 |
| M1-C8 | Upgrade spares agents | Newer coordinator from a new folder: host and agents keep PID; sessions adopted | Upgrade drill | KAI-010 SC9 |
| M1-C9 | Local access is restricted | Socket directory `0700`, socket `0600`; second OS user refused; missing token refused. `Phase P: P.5`: W1 to W4 pass. | Access tests | KAI-010 SC8 |
| M1-C10 | Startup order holds | 100% of traced starts follow section 5.1 | Startup trace | KAI-010 R1 |
| M1-C11 | Recovery is prompt | Restart to `ready` with 30 adopted sessions at or under 3 s at p95 over 30 trials | Monotonic timing | Informs KAI-011 |
| M1-C12 | Retries never repeat an effect | 100 retried `session.create` and `session.terminate` commands give one effect each | Fault injection | KAI-010 SC3 |
| M1-C13 | `Phase P: P.5` Windows task settings read back | No execution time limit; no battery stop; daemons in no app process's job object | Settings and handle inspection | KAI-010 SC10 |
| M1-C14 | A long run holds | 24 hours, 10 sessions, sleep and wake: zero process deaths; RSS growth under 1 MiB per hour per process over the final 12 hours. Phase 0.5 runs 8 hours with the final 4 hours judged (the maintainer, 2026-11-16); the 24-hour run moves to outline 5.5 (the maintainer, 2026-11-18) | Soak | KAI-010 SC11 |
| M1-C15 | Resume starts a new generation | After a host kill, resume spawns the record's `resume_argv` at `runtime_epoch + 1` under the same recorded `task_id` and `agent_id`; no path continues the dead runtime | Spike session with a recorded `resume_argv`; live Codex resume is Phase 1 (outline 1.6) | KAI-010 SC14 |
| M1-C16 | Protocol mismatch refuses mutation | Every mutation refused with guidance at a major mismatch; reads still work | Handshake test | Master plan B9 |
| M1-C17 | Logout and reboot are measured | Each logout and reboot row records expected and observed results, and each matches master plan §5.1; AP-07 updated from the measurements. `Phase P: P.5`: Windows behavior, Linux linger and fallback. | Measured drill | KAI-010 SC12 |
| M1-C18 | A macOS crash loop stops | 5 induced crashes within 10 minutes: the fifth restart exits `0`, launchd does not relaunch, and the fault is logged and reported | Fault injection through a real LaunchAgent | Informs KAI-010 |

**Suites.** `conformance/survival/` (suite ID `service-survival`) holds the kill matrix, hazard tests, and access tests. `conformance/pty/` stays green on the selected host (KAI-010 SC13).

### 10.1 Master plan gate map

| §1.1 cell | Refined by |
|---|---|
| B8: `kairosd` and `kairos-pty` run independently as per-user services | M1-C1, M1-C4 |
| B8: LaunchAgent, user logon task, systemd user unit | M1-C1, M1-C13, [M13](m13-desktop-shell.md) section 6 |
| B8: UI exit and coordinator restart leave agents running | M1-C2, M1-C3 |
| B8: conformance proves it on macOS in Phase 0, and on Windows and Linux in Phase P | Every M1 criterion on macOS, then `Phase P: P.5` |

## 11. Master plan trace

| Master plan M1 text | Section here |
|---|---|
| Purpose: single authoritative process | 1 |
| Purpose: built from proven parts | 3, AP-02 |
| Owns: KSP endpoint and singleton lock | 3, 4 |
| Owns: domain services, database worker | 2, 13 |
| Owns: terminal state worker | 2, AP-01. **Moves to `kairos-term` under D1; AP-01 carries the amendment.** |
| Owns: provider adapters, operation journal, backup, analytics | 13 |
| Starts as a per-user service from a versioned folder | 5, 6.4, [M13](m13-desktop-shell.md) sections 5 and 6 |
| Exposes KSP v1 on a user-only endpoint | 4, 8 |
| Optional remote endpoint | 13 |
| Routes every mutation through command handling | 8 rules, 13 |
| Supervises the PTY host; reconciles after restart | 6, 7 |
| Startup recovery order | 5.1 |
| Interfaces: KSP v1 | 8 |
| Interfaces: framed IPC to the PTY host | [M2](m2-pty-host.md) |
| Interfaces: Git CLI, filesystem | 13 |
| Failure: crash or upgrade spares agents | 5.3, 6.4, 9 |
| Failure: reconcile from journal and durable records | 5.1, 7 |
| Failure: never replays commands | 7, 9 |
| MVP items B4, B8, B9, B10 | 10.1. B4, B9, B10 are refined by M8, M4, and M5 documents, outside Phase 0. |

## 12. Open questions

| Question | Owner | Gate |
|---|---|---|
| Which mechanism meets W1 to W4 on Windows | Phase P | `Phase P: P.5` |
| Does Task Scheduler restart a crashed `kairosd`? `RestartOnFailure` may cover only failed starts (**not verified**). If not, the app and CLI restart the task when connect fails. | Phase P | `Phase P: P.5` |
| Can a standard user register a logon-triggered task without admin? If not, use an `HKCU` Run entry. (**Not verified.**) | Phase P | `Phase P: P.4` |
| Do macOS and Linux need extra power settings so a background daemon is not throttled? | KAI-010, then Phase P | SC2, SC11 on macOS; `Phase P: P.5` on Linux |
| Resource targets final values | KAI-011 | Master plan §9 row, unchanged |
| Codex hooks trust review | Phase 1 | Master plan §9 row, unchanged |

## 13. Later-phase content

- **Windows and Linux service behavior.** `Phase P: P.5`.
- **Command handling, receipts, semantic events (P3).** Phase 1 subset for the launch pipeline and CLI receipts (outlines 1.7 and 1.10); hardening at 2.1 and 2.5.
- **Database worker and migrations.** Phase 1, outline 1.2, and M5.
- **Operation journal and restart reconciliation.** The launch kinds (`agent.launch`, `session.spawn`, `session.resume`, `workspace.provision`) land at outline 1.7, because its gate is that an ambiguous spawn reconciles without duplicate agents. Every other kind and the full fault-injection matrix land at outline 2.5. The journal is defined in [M5](m5-storage.md) §6.
- **Domain services, provider adapters.** Phase 1, outlines 1.3 and 1.6.
- **Backup and restore.** Phase 2, outline 2.4.
- **Analytics and report generation.** Phases 1 and 4, M10 and M11.
- **Remote endpoint.** Phase 4, M12.
- **Full KSP surface.** Phase 2, outline 2.3, in the M4 document.
