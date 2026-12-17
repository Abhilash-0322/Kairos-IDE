# M3: Terminal state service

**Status:** Phase 0 contract, draft 2026-11-06 (KAI-005). No Kairos code exists. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Proposals live in the [amendment register](phase-0-amendment-proposals.md).

**Consumers.** KAI-007 builds and tests this contract. KAI-010 uses the adapter for reattach.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS, and Windows and Linux move to unscheduled Phase P. This contract still covers every OS, because the master plan's platform-seam rule lets work be tested on macOS only but forbids assuming it. Anything labeled `Phase P` with an outline item is not tested in Phase 0. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Decisions (the maintainer, 2026-11-06).** D1: models live in `kairos-term`, a separate process the PTY host owns and supervises. D3 (option B): the adapter restores the eight guaranteed items in section 4, four items are approximate by name, hyperlinks and titles are live-only, and images and OSC 52 are off; a tier moves only by master plan amendment with the maintainer's approval.

**Amendment A2 (folded 2026-11-12, KAI-022).** KAI-007's approved A2 clarifications are in sections 3, 4, 5.1, 6, 7, and 9: `ModelSpec.key`, `ClientBinding.onParsed` and `drain()`, `SnapshotResult.retryable`, the ?12 rule, restore steps 1 to 3b, 8, and 11, and the added `approximations` names. They match `packages/terminal-state/src` as merged on `main`. KAI-021 routed the fold (Phase 1 brief D1, 2026-11-12); KAI-007's request records the maintainer's approval of A1 only, not of A2. A2 adds two named, flagged edge cases to the guaranteed saved-cursor and charset rows (section 4). Whether those count as tier moves under D3 is HUMAN REVIEW item HR-K22-1 (KAI-022 agent log, 2026-11-15); the working assumption is that they do not, because the item stays guaranteed and only a named, flagged state is approximate, as D3 does for its four approximate items.

**Evidence labels.** "Tested" means I ran `@xterm/headless` 6.0.0 and addon-serialize 0.14.0 on 2026-11-06. "Source" means I read the pinned source. Neither replaces KAI-007's corpus. Nothing here has been tested in real `@xterm/xterm`.

## 1. Purpose

M3 holds bounded canonical terminal state per session, so any client can reattach faithfully without unbounded memory.

## 2. Owned state

| State | Where | Bound |
|---|---|---|
| One headless model per session | `kairos-term`, a child of the PTY host | Section 10 |
| Applied position per session | `kairos-term` | u64 |
| Snapshots | Built on demand, never stored | `snapshot_max_bytes` |
| Session palette | `kairos-term` | 16 ANSI plus 3 named colors |
| Fidelity status | Stored in `kairos-term`; the host owns a `gap` decision after a rebuild and passes it in `model.open` | Per session |

The ring, `seq`, leases, and the tail belong to the host ([M2](m2-pty-host.md) section 8). M3 consumes them.

**Worker pool.** `kairos-term` runs `min(4, logical cores - 1)` worker threads. A session is pinned to one worker at `model.open`, which gives one ordered stream per session. A worker serves its sessions round-robin, at most 64 KiB per turn. Parsing never runs on a control loop (§5.4).

**Hidden panes.** A hidden pane keeps its model. Its renderer and GPU resources are released on the client. The model does not know a pane is hidden.

## 3. `TerminalStateAdapter` API

The adapter is the only code importing `@xterm/headless` or addon-serialize. Its public types expose no `@xterm/*` type, so a second in-memory implementation passes the same contract tests (KAI-007 R1).

```ts
export interface TerminalStateAdapter {
  readonly engine: { name: string, version: string, adapterVersion: string }
  selfTest(): SelfTestResult                  // section 5.4; run once per process
  open(spec: ModelSpec): TerminalModel
}

export type ModelSpec = {
  cols: number, rows: number,                 // dimensions in force at firstSeq
  firstSeq: number,                           // seq of the first event the model will see
  fidelity: "declared" | "gap",               // set by the host; gap after a partial rebuild
  scrollbackLines: number,                    // section 10
  palette: Palette,                           // section 8
  key?: SessionKey                            // stamped into SnapshotMeta (section 6); model.open sends Key (M2 section 9)
}

export type SessionKey = { session_id: string, runtime_epoch: number }

export type StreamEvent =
  | { kind: "output", seq: number, bytes: Uint8Array, replay: boolean }
  | { kind: "resize", seq: number, cols: number, rows: number }

export interface TerminalModel {
  apply(event: StreamEvent): Promise<void>    // resolves when parsed; strictly in seq order
  snapshot(opts: SnapshotOptions): Promise<SnapshotResult>
  status(): ModelStatus
  onReply(listener: (bytes: Uint8Array, afterSeq: number) => void): Disposable
  close(): void
}

export type SnapshotOptions = { maxBytes: number, waitMs: number }
export type SelfTestResult = { ok: boolean, failed: string[] }
export type Disposable = { dispose(): void }
export type Dims = { cols: number, rows: number }

export type SnapshotResult =
  | { ok: true, meta: SnapshotMeta, payload: Uint8Array }
  | { ok: false, status: "unfaithful", reason: UnfaithfulReason, retryable: boolean }  // retryable per section 7

export type ModelStatus = {
  appliedSeq: number, cols: number, rows: number,
  fidelity: "declared" | "gap", activeBuffer: "normal" | "alternate"
}
```

**`apply` rules.**

1. The first event must equal `firstSeq`; after that, `seq` must equal `appliedSeq + 1`. Anything else rejects, because the host owns order.
2. Output goes to the engine as bytes, never decoded first, so a split UTF-8 sequence survives (tested).
3. `apply` resolves from the engine's write callback. That callback is the flow control. It drives `model.applied`, which frees the ring. `writeSync` is never used.
4. When `replay` is true, replies are discarded.

**The client side.** The same package exports a binding for real `@xterm/xterm`.

```ts
export interface ClientBinding {
  install(snapshot: { meta: SnapshotMeta, payload: Uint8Array }, view: Dims): Promise<void>
  apply(event: StreamEvent): "applied" | "duplicate" | "gap"
  readonly appliedSeq: number
  onParsed(listener: (seq: number) => void): Disposable  // fires from the write callback; drives terminal.ack
  drain(): Promise<void>                      // resolves once every accepted event is parsed
  dispose(): void
}
```

`onParsed` exists because section 9 stage 7 sends `terminal.ack` only after xterm's write callback; `apply` returns before parsing finishes. A resize fires `onParsed` after it runs, so it lands after earlier output. `drain()` lets `install` and tests wait for the parser.

`apply` returns `"gap"` until `install` resolves, and after any gap until the next `install` resolves. The view therefore buffers tail frames that arrive during install (section 9 stage 5) and passes them to `apply` only after `install` resolves. Passing them earlier makes every one a gap and restarts the attach in a loop.

`install` checks, in this order: `E_FORMAT` for a `format` other than 1; `E_DIM_MISMATCH` when `view` differs from `meta`, then when the terminal's own size differs from `meta`; `E_HASH_MISMATCH` when `bytes` or `sha256` disagree with the payload. The first failing check is the one reported. The caller resizes the terminal to the snapshot's dimensions first. A viewer wanting other dimensions applies them afterward as a resize, in stream order. This keeps restore identical to an uninterrupted terminal given the same resizes (KAI-007 SC10).

## 4. Declared capability set

`TERM=xterm-256color`. Each item has one tier, and every guaranteed item maps to a test (KAI-007 SC13). This set is the decided D3 restoration target, and an item changes tier only by master plan amendment with the maintainer's approval.

| Item | Tier | How it is preserved | Test |
|---|---|---|---|
| Characters, width, wrap flags | Guaranteed | Serializer | M3-C3 |
| Colors: 16, 256, truecolor; SGR attributes | Guaranteed | Adapter content serializer (KAI-007 amendment A1, approved 2026-11-12) | M3-C3 |
| Normal and alternate buffers, active buffer | Guaranteed | Serializer | M3-C3 |
| Cursor position, including pending wrap | Guaranteed | Serializer, then adapter | M3-C3, M3-C21 |
| Modes ?1, ?66, ?2004, 4, ?45, ?1004, ?7 | Guaranteed | Adapter, from public `modes` | M3-C3 |
| Origin mode ?6 | Guaranteed | Adapter. The serializer's `?6h` homes the cursor (tested: source [3,3], restored [0,0]) | M3-C21 |
| Mouse tracking ?9, ?1000, ?1002, ?1003 | Guaranteed | Adapter, from public `modes` | M3-C3 |
| **Mouse encoding ?1006, ?1016** | Guaranteed | Adapter | M3-C6 |
| **Scroll region DECSTBM, per buffer** | Guaranteed | Adapter | M3-C7 |
| **Cursor visibility ?25** | Guaranteed | Adapter | M3-C18 |
| **Synchronized output ?2026** | Guaranteed | Adapter, section 5.3 | M3-C17 |
| **Saved cursor DECSC: position, pen, charset** | Guaranteed, except the flagged edge case `saved_cursor_pending_wrap` | Adapter | M3-C18 |
| **Charsets G0-G3 and active shift** | Guaranteed, except the flagged edge case `charset_after_decrc` | Adapter | M3-C18 |
| **Cursor style DECSCUSR, blink ?12** | Guaranteed | Adapter. ?12 is restored only when the application sent ?12h or ?12l, tracked by a parser hook (A2) | M3-C18 |
| **Tab stops, per buffer** | Guaranteed | Adapter | M3-C18 |
| Parser mid-sequence state | Carried | Section 5.2 | M3-C5 |
| App-set palette (OSC 4, 10, 11, 12 set forms) | Approximate | Client keeps its theme. Flagged in `approximations`. | M3-C14 |
| DECSCA protected cells | Approximate | Selective erase may differ. Flagged. | M3-C14 |
| REP (`CSI b`), combining mark, or ZWJ whose preceding character fell before the cut | Approximate only when `preceding_character` is flagged | The payload reprints the last printed cell with the live pen (section 5.1 step 11), so the join and REP work across the cut. It cannot under insert mode, when the cell's colours or underline differ from the live pen, when the cell is hyperlinked, or when the cell before the cursor cannot be located; the tail may then join or repeat wrongly. | M3-C14 |
| Scrollback beyond `snapshot_max_bytes` | Approximate | Oldest rows dropped, count flagged | M3-C20 |
| OSC 8 hyperlinks | Live-only | Link target is lost; the underline survives (tested) | M3-C14 |
| Window and icon titles | Live-only | Not serialized (tested) | M3-C14 |
| Inline images | Off | Ignored | M3-C14 |
| OSC 52 clipboard | Off | Ignored | M3-C14 |
| Selection, viewport scroll offset, bell | Client-local | Not terminal state | None |

Bold rows are what addon-serialize 0.14.0 omits. "Cursor modes" in the master plan means ?1, ?25, DECSCUSR, and ?12.

**`approximations` names.** A snapshot lists each name whose state is live at the cut and cannot be carried exactly. The adapter emits exactly these:

| Name | Live state the snapshot cannot carry exactly |
|---|---|
| `palette_set` | The application set a palette colour (section 8) |
| `scrollback_dropped` | The size cap removed scrollback rows (section 6); the count is in `scrollback_dropped_rows` |
| `preceding_character` | The parser's preceding character could not be reprinted (step 11) |
| `charset_after_decrc` | DECRC left a charset in effect that no G-set holds, and the saved cursor no longer carries it (step 8) |
| `saved_cursor_pending_wrap` | The active saved cursor was in pending wrap; the restored one sits in the last column without it |
| `hyperlink_open` | The live pen carries an OSC 8 link; the continuation prints without its target |

Reverse video ?5 needs no row: xterm.js does not implement it (source). Mouse encodings 1005 and 1015 are likewise unimplemented (source).

## 5. Snapshot construction

### 5.1 Restore order

A snapshot payload is one VT byte stream. Written to a fresh terminal of the same size, it reproduces the state. **Order is part of the contract**, because several steps move the cursor as a side effect. DECSTBM and ?6h both home the cursor (source).

| # | Segment | Emits | Why here |
|---|---|---|---|
| 1 | Normal buffer | Wrapped-first-line prefix when needed, then serializer output with `excludeModes` and `excludeAltBuffer` | Content must land under default margins |
| 2 | Normal extras, only when alternate is active | Normal margins, tab stops, then the normal saved cursor (move, pen, charset, `ESC 7`), then `CSI 0m` and G0 = B | ?1049l restores this cursor later, so it is saved before the switch |
| 3 | Alternate buffer, when active | `?1047h`, `CSI H`, wrapped-first-line prefix when needed, alternate content | `?1047h` switches without saving the cursor or filling with the pen's background, so step 2's saved cursor and the fill colour are each exact (A2) |
| 3b | Alternate saved cursor, only when normal is active and the alternate saved cursor is not default | `?1047h`, alternate saved cursor ending `ESC 7`, `?1047l` | xterm keeps it across leaving and re-entering the alternate screen, so a later DECRC observes it. Leaving clears only content. |
| 4 | Active margins | `CSI t;b r` when not default | Homes the cursor, so it precedes step 8 |
| 5 | Saved cursor | Move, pen, charset, then `ESC 7` | Needs a free cursor; step 8 restores the real one. Flags `saved_cursor_pending_wrap` when the saved column is past the last column. |
| 6 | Modes | Public `modes`, adapter-generated | ?6h homes the cursor, so it precedes step 8 |
| 7 | Tracked modes | ?25l, mouse encoding, DECSCUSR, ?12 only when the application set it, tab stops | Have no cursor side effect that step 8 does not fix |
| 8 | Final cursor and pen | `CUP`, origin-relative when ?6 is set; insert mode; SGR pen; charsets G0-G3; shift. When the charset in effect differs from the active G-set's but equals the saved cursor's, then `ESC 8`, the cursor again, and the pen; otherwise flag `charset_after_decrc`. | The last cursor write |
| 9 | Pending wrap | Reprint the last cell of the cursor row, when pending wrap is set | `CUP` cannot express pending wrap; a reprint can |
| 10 | Synchronized output | `?2026h`, when active | Must follow all paint except the step 11 reprint, which the synchronized-output buffer holds like any other paint |
| 11 | Preceding character, then parser carry | Reprint the last printed cell with the live pen at its own position, when the parser holds a preceding character; then the raw carried bytes | xterm's `precedingJoinState` decides whether a combining mark or ZWJ after the cut joins, and REP repeats it. Any CSI after the reprint would clear it, so only the carry follows. The carry must be last; the tail continues from here. |

Steps 2, 3b, 9, and the step 11 reprint are adapter work the serializer does not need alone. Pending wrap survives the serializer (tested), but steps 4 to 8 would destroy it.

**Wrapped first line.** Serialized content starts on a fresh line 0, so a first line whose wrap flag is set (its predecessor scrolled away) would lose the flag, which changes reflow on a later resize (seen in `less-pager.json`). The prefix prints `cols + 1` filler characters to wrap onto line 1, scrolls line 0 away with `SU` (discarded, never into scrollback), homes, and erases the filler with `ECH`. Line 0 is then wrapped and blank, ready for the content.

Segments 1 and 3 come from two `serialize()` calls, one per segment. Segment 1 uses `excludeModes` and `excludeAltBuffer`, so it holds the normal buffer only. Segment 3 uses a second call without `excludeAltBuffer`, and the adapter takes only the part after the first `ESC[?1049h ESC[H`, then emits it behind its own `?1047h`. Serialized content holds only SGR, cursor movement, and text, so that sequence cannot occur earlier.

### 5.2 Parser state

Serialized output carries no parser state (tested: a partial CSI vanishes). A snapshot taken mid-sequence would otherwise print the rest of the sequence as stray glyphs.

**Choice: carry the partial sequence forward.** KAI-007 R4 allows either carrying or ground-only. Ground-only cannot bound its wait under a flood, and every-cut-point testing needs an answer at any cut.

1. The adapter runs a byte-level `GroundTracker` over each output event. It is a small state machine covering ESC, CSI, OSC, DCS, SOS, PM, APC, and UTF-8 continuation bytes.
2. At the end of each event, the tracker holds the bytes since the last ground state. These are the carry.
3. A snapshot appends the carry as its final segment. The client's parser then sits exactly where the model's does.
4. Carry above `carry_max_bytes` means a long string sequence. The snapshot waits for ground. This wait and the section 5.3 synchronized-output wait share one deadline of at most `waitMs` between them. If ground does not arrive, the snapshot returns `unfaithful` with reason `parser_carry_over_cap`.

Writing carry then tail into a fresh terminal matched the uninterrupted terminal (tested on one CSI case). KAI-007 runs this at every forced cut point. A test-only assertion compares the tracker against the engine's private parser state.

### 5.3 Synchronized output

Addon-serialize skips ?2026 as temporary. The public `modes.synchronizedOutputMode` reports it. A snapshot taken inside a synchronized block may show a half-drawn frame.

1. If the mode is active when a snapshot is requested, the model keeps applying events until the block ends or the shared wait deadline (section 5.2) expires. Real TUIs finish a frame in far less than the 100 ms default.
2. When the block ends, the snapshot captures at that point.
3. On timeout, the snapshot captures anyway. It sets `sync_active: true` and ends with `?2026h`.
4. The client then holds paint until the tail delivers `?2026l`, or until xterm's own 1,000 ms safety timeout expires (source: `RenderService.ts`). A live terminal behaves the same way, so a torn frame is never presented as final by Kairos.

Headless has no render timer, so an application that dies inside a block leaves the mode on in the model. The snapshot then costs `waitMs` and restores the same state.

### 5.4 Reading engine state

Most omitted state has no public accessor. KAI-007's task plan suggests parser hooks. This contract chooses **reading the engine's private state at snapshot time**, for these reasons:

1. Shadow tracking must reimplement engine semantics. Resize resets margins (tested). Margins, tabs, and saved cursors are per buffer (tested and source). RIS and DECSTR reset several items at once (source).
2. A read cannot diverge from the engine. A shadow can.
3. It costs nothing while streaming.
4. addon-serialize itself reads the private pen, so the risk is already accepted at this version pin.

| Item | Read from |
|---|---|
| Margins | `_core.buffers.normal` and `.alt`, `scrollTop`, `scrollBottom` |
| Saved cursor | Same buffers, `savedX`, `savedY`, `savedCurAttrData`, `savedCharset` |
| Tab stops | Same buffers, `tabs` |
| Mouse encoding | `_core.coreMouseService.activeEncoding` |
| Cursor visibility | `_core.coreService.isCursorHidden` |
| Cursor style and blink | `_core.coreService.decPrivateModes` |
| Charsets | `_core._charsetService`: `_charsets`, `glevel`, `charset` |
| Pen | `_core._inputHandler._curAttrData` |

All of these read correctly on the pinned version (tested).

**Containment.** One file, `packages/terminal-state/src/engine-probe.ts`, holds every private read. `selfTest()` writes known sequences to a scratch terminal at process start and checks each read. A failed self-test makes every snapshot return `unfaithful` with reason `probe_failed`. An upstream version bump therefore fails closed, and it fails in one place. KAI-004's lint rule keeps `@xterm/*` headless use inside `packages/terminal-state`.

## 6. Snapshot format

```ts
type SnapshotMeta = {
  session_id: string, runtime_epoch: number,
  snapshot_id: string, format: 1,
  seq: number,                     // N: every event through N is included
  cols: number, rows: number,      // dimensions at N
  bytes: number, chunks: number, sha256: string,
  fidelity: "declared" | "gap",
  approximations: string[],        // section 4 "approximations names" active in this snapshot
  scrollback_rows: number,
  scrollback_dropped_rows: number,
  active_buffer: "normal" | "alternate",
  sync_active: boolean,
  carry_bytes: number,
  engine: { name: string, version: string, adapter_version: string },
  captured_at: string
}
```

`session_id` and `runtime_epoch` come from `ModelSpec.key`, which `kairos-term` fills from the `Key` that `model.open` carries ([M2](m2-pty-host.md) section 9).

The tail starts at `seq + 1`. The payload streams as `snapshot_chunk` frames, one snapshot at a time per session per connection ([M2](m2-pty-host.md) section 7.9). The client verifies `sha256` before installing.

**Size cap.**

1. Build at the full retained scrollback. If the result fits `maxBytes`, use it.
2. Otherwise halve the scrollback rows and rebuild, until it fits.
3. The viewport is always complete. If the viewport alone exceeds `maxBytes`, return `unfaithful` with reason `over_cap`.
4. `scrollback_dropped_rows` states what was removed.

**Indicative sizes** (tested, Node 24.9.0, loaded machine). At 200 columns and 2,000 rows: 422 KB for simple colored text, and 7.6 MB with a unique truecolor per cell. Serialize took 15 ms and 72 ms. KAI-007 SC12 measures the real figures.

**Capture point.** A worker runs one task at a time per session, between `apply` completions. A snapshot therefore sees exactly the events through N, with no race.

**Secrets.** A snapshot reproduces the screen, so a secret an application echoed appears in the payload, and redaction would break cell-exact fidelity. The master plan §2.2 no-secrets promise is therefore scoped to values Kairos injects, and canary tests cover injected values only. This scoping is recorded as an amendment proposal against §2.2's wording.

## 7. Fidelity status

| Status | Meaning | Client shows |
|---|---|---|
| `declared` | The model saw the whole stream, and the snapshot meets section 4 | Normal |
| `gap` | The model missed bytes after a `kairos-term` crash. The host owns this decision after a rebuild and passes it in `model.open`. Sticky for this runtime. | A visible "terminal state incomplete" marker |
| `unfaithful` | Snapshot refused. Reason in `E_SNAPSHOT_UNFAITHFUL`. | An explicit error with retry |

```ts
type UnfaithfulReason = "parser_carry_over_cap" | "over_cap" | "probe_failed" | "engine_error" | "tail_expired"
```

`retryable` is set per reason. The adapter returns it in `SnapshotResult` (section 3), and `E_SNAPSHOT_UNFAITHFUL` carries the same value, so this table is the only mapping.

| Reason | Retryable | Meaning |
|---|---|---|
| `parser_carry_over_cap` | Yes | The carry never returned to ground within the shared wait; a retry may find it |
| `over_cap` | No | The viewport alone exceeds `maxBytes` |
| `probe_failed` | No | `selfTest` failed; the engine fails closed |
| `engine_error` | No | The engine threw during snapshot construction |
| `tail_expired` | Yes | The ring moved past the subscribe position before the tail attached; restart the attach |

**No silent fallback.** No code path substitutes a raw byte ring buffer for a model. If fidelity fails in KAI-007: repair the adapter first, then evaluate a native model, and report the failing fixture to the maintainer.

## 8. Device queries and palette

**Rule.** The model is the sole source of automatic PTY query replies. A client never answers one.

| Query | Answered by | Evidence |
|---|---|---|
| DA1 `CSI c`, DA2 `CSI > c` | Engine | Tested |
| DSR `CSI 5 n`, CPR `CSI 6 n`, DECXCPR `CSI ? 6 n` | Engine | Tested |
| DECRQM `CSI ? Ps $ p`, DECRQSS | Engine | Tested |
| XTWINOPS 18 (size in characters) | Engine, with `windowOptions.getWinSizeChars` enabled | Off by default (tested); source shows the option |
| OSC 4, 10, 11, 12 queries | **Adapter**, from the palette | No engine reply in headless (tested). Reply code is browser-only (source). An OSC handler replying through the adapter worked (tested on OSC 11). |
| XTWINOPS 14 (pixel size), DA3, XTVERSION | Nobody | Declared unsupported |

```ts
type Palette = { fg: string, bg: string, cursor: string, ansi: string[] }  // "#rrggbb"; ansi has 16 entries
```

The coordinator supplies the palette at spawn. Replies use `rgb:rrrr/gggg/bbbb`, terminated by ST. Indexes 16 to 255 use xterm's standard cube and gray ramp. An application that sets a color updates the session palette, so later queries agree, and the name `palette_set` joins `approximations`.

**Client suppression.** `ClientBinding` registers handlers that swallow query sequences for the terminal's whole life, so install, replay, and live output behave identically. The full set: DA1, DA2, DA3, DSR and CPR (`CSI n`), DECXCPR and DECDSR (`CSI ? n`), DECRQM in ANSI and DEC forms, XTVERSION (`CSI > q`), the keyboard-protocol query (`CSI ? u`), XTWINOPS report requests 11, 13 to 16, and 18 to 21 (other `CSI t` forms pass through), DECRQSS, XTGETTCAP, and the query forms of OSC 4, 10, 11, and 12, leaving set forms alone (`client-binding.ts`, `suppressReplies`). Tested on headless: 0 replies for DA1, DA2, DSR, CPR, DECXCPR, DECRQM, and DECRQSS once hooks return true; the rest are untested. **Not tested in real `@xterm/xterm`;** M3-C8 closes that.

Focus reports and mouse reports are not query replies. They come from user action and travel as input under the lease.

**Replay.** Replay-flagged events produce no replies. `onReply` fires only for live events, and exactly once per query.

## 9. Attach and reattach (P2)

Client, `kairosd`, host, and model all take part.

**Endpoints.** M3 adds no wire message of its own. These [M4](m4-ksp.md) Terminal and Sessions endpoints carry its contract. Bodies and errors live where the table points; M4 sections 6.3 and 6.4 own the KSP rules around them.

| M4 endpoint | Purpose here | KSP schema | Host message |
|---|---|---|---|
| `session.attach` | Choose tail or snapshot | [M1](m1-coordinator.md) section 8 | `stream.subscribe` |
| `terminal.snapshot` | Fresh snapshot | M1 section 8 | `stream.snapshot`, [M2](m2-pty-host.md) section 7.9 |
| `terminal.ack` | Client flow control | M1 section 8 | `stream.ack` |
| `terminal.input` | Writes under the lease | M1 section 8 | `input` frame, M2 section 7.4 |
| `terminal.resize` | Resize under the lease | M1 section 8 | `pty.resize` |
| `lease.acquire` | Writer lease | M1 section 8 | `lease.set` |

```mermaid
sequenceDiagram
  participant V as Client view
  participant K as kairosd
  participant H as kairos-pty
  participant M as kairos-term
  V->>K: session.attach (key, after_seq null)
  K->>H: stream.snapshot
  H->>M: model.snapshot
  M-->>H: SnapshotMeta at seq N
  H-->>K: SnapshotMeta at seq N
  K->>H: stream.subscribe (lossy, from_seq N+1)
  H-->>K: first_seq N+1
  M-->>H: snapshot chunks
  H-->>K: snapshot chunks
  K-->>V: mode snapshot, SnapshotMeta, chunks
  V->>V: verify sha256, install at dims
  H-->>K: output and stream.resize from N+1
  K-->>V: output and terminal.resized from N+1
  V->>V: apply each seq exactly once
  V->>K: terminal.ack (through_seq)
  V->>K: lease.acquire
  K->>H: lease.set (generation raised)
  K-->>V: lease_gen
  V->>K: terminal.input (lease_gen)
  K->>H: input frame (lease_gen)
```

| # | Stage | Rule | Failure |
|---|---|---|---|
| 1 | Choose path | `after_seq` set and still in the ring gives `mode: "tail"`. Null or expired gives a snapshot. | None |
| 2 | Capture | Section 5. Snapshot at N with dimensions. | `unfaithful` goes to the client |
| 3 | Subscribe | `kairosd` sends `stream.subscribe` from N+1 as soon as the `SnapshotMeta` response arrives, before the chunks. | `E_SEQ_EXPIRED`: restart at stage 2, up to 3 times, then report `E_SNAPSHOT_UNFAITHFUL` with reason `tail_expired` |
| 4 | Install | Client verifies `sha256`, sizes to the snapshot, writes the payload. Device replies stay swallowed. | Hash or dimension mismatch: discard, restart at stage 2 |
| 5 | Tail | Client buffers frames that arrive during install, then applies them from N+1. Buffer cap is `client_window`. | Over cap: `terminal.resync`, restart at stage 1 with null |
| 6 | Exactly once | `seq` at or below `appliedSeq` is dropped. `appliedSeq + 1` applies. Anything higher is a gap. | Gap: stop applying, restart at stage 1. Never parse across a gap. |
| 7 | Ack | `terminal.ack` follows the xterm write callback, which `ClientBinding.onParsed` exposes per `seq` | Late acks hit `client_window` |
| 8 | Write | Input and resize need the lease. Watching does not. | Stale `lease_gen`: `E_LEASE_FENCED`. The client states it lost the lease. |

**Tail cap and expiry.** The tail is the host ring, capped at `ring_bytes` (2 MiB). A view that leaves it gets `stream.overrun` at the coordinator and `terminal.resync` at the client, and it restarts from a newer snapshot. Nothing skips silently.

**Slow viewers.** A viewer loses its pending stream and re-snapshots. It never stalls an agent. That is rule F3 in [M2](m2-pty-host.md) section 8.2.

**Parser saturation.** If `kairos-term` falls behind, that session's PTY reads pause at `ring_high` and resume at `ring_low`. No byte is lost.

**Lease fencing.** The host enforces `lease_gen` on input and resize ([M2](m2-pty-host.md) section 7.5). Phase 0 attaches one view per session; multi-view fan-out is specified at outline 2.6. One view holds the lease. Model replies need no lease.

**Reconnect budget.** §5.2 gives 1 s from client connect to a usable focused pane. KAI-007 SC12 holds serialize plus install to 500 ms of that at p95. Connection, handshake, and transfer share the rest.

## 10. Limits

| Limit | Value | Reason |
|---|---|---|
| `scrollback_lines` | 2,000, default and maximum in v1 | §5.2 workload. Host and client must agree. |
| `snapshot_max_bytes` | 8,388,608 | Covers the 7.6 MB worst case measured above |
| `carry_max_bytes` | 65,536 | Longer strings are usually image payloads, which are off |
| `waitMs` | Default 100, maximum 500 | One deadline shared by the ground wait and the synchronized-output wait (sections 5.2 and 5.3) |
| `workers` | `min(4, logical cores - 1)` | Bounded CPU executor, §5.4 |
| Model marginal memory | At or under 12 MiB per session | 8 MiB indicative at 200 by 2,050 |
| `kairos-term` RSS | At or under 400 MiB at 30 sessions | 287 MiB indicative |
| Parser queue | Bounded by `ring_high` | One buffer, no separate queue |

`cols`, `rows`, and ring limits are in [M2](m2-pty-host.md) section 4.4.

xterm discards input above a 50 MB write backlog (source: `WriteBuffer.ts`). Rule 3 of section 3 keeps the backlog near one chunk, so that limit is never reached.

## 11. Failure behavior

| Failure | Behavior | Evidence required |
|---|---|---|
| Slow viewer | Re-snapshot; agent unaffected | M3-C9, M2-C12 |
| Parser saturated | Reads pause at the watermark, zero loss | M3-C12 |
| `kairos-term` crash | [M2](m2-pty-host.md) section 9. Fidelity becomes `gap` if the ring lost `seq` 1. | M2-C15 |
| Upstream engine change | `selfTest` fails closed | M3-C19 |
| Fidelity gate fails | Repair the adapter, then evaluate a native model, then report to the maintainer | KAI-007 R8 |
| Snapshot over cap | Scrollback shrinks and is flagged; viewport over cap is `unfaithful` | M3-C20 |

## 12. Success criteria

Every criterion runs in `conformance/terminal/` (suite ID `terminal-fidelity`) on macOS unless labeled. KAI-007 implements them. Every row repeats at `Phase P: P.3`, with fixtures captured on each OS.

| ID | Criterion | Threshold | Method | Task SC |
|---|---|---|---|---|
| M3-C1 | Corpus is complete and pinned | vim, less, htop, Codex, Claude Code, fragmented CSI/OSC/DCS, resize and reflow, wide characters, queries; every fixture has a digest and program version. `Phase P: P.3`: ConPTY-captured fixtures and a named htop equivalent. | Corpus index check | KAI-007 SC1 |
| M3-C2 | Comparator can fail | One mutated cell, attribute, mode, and cursor field each fail and name the location | Mutation test, run first | KAI-007 SC2 |
| M3-C3 | Restored grids match | Zero mismatches in guaranteed state across all fixtures and cut points, in real `@xterm/xterm`. Headless sweep only after sampled parity. | Cell comparator | KAI-007 SC3 |
| M3-C4 | Continuation matches | Grid equals the uninterrupted terminal at stream end and at 500 seeded offsets per fixture | Tail replay | KAI-007 SC4 |
| M3-C5 | Cut points hit hard places | Every chunk boundary, or 500 seeded points over 10,000 chunks; forced inside CSI, OSC, DCS, UTF-8, sync blocks, and alt-screen edges; zero stray glyphs | Sweep | KAI-007 SC5 |
| M3-C6 | Mode 1006 restored | After restore, a click gives a bit-identical SGR report; test fails with restoration off | Real xterm | KAI-007 SC6 |
| M3-C7 | Scroll regions survive | Active DECSTBM scrolls identically; test fails with restoration off | Fixture | KAI-007 SC7 |
| M3-C8 | Queries answered once | DA1, DA2, DSR, CPR, and OSC colours in the tail: model replies once, client zero, replay zero | Reply counter | KAI-007 SC8 |
| M3-C9 | Tail applies exactly once | Injected duplicates dropped, gaps force a snapshot, expiry restarts; 100% of injections | Fault injection | KAI-007 SC9 |
| M3-C10 | Hidden-pane model cost is bounded | At or under 12 MiB marginal per session at 200 by 2,000; `kairos-term` at or under 400 MiB at 30 sessions | RSS at 1, 10, 30 models | KAI-007 SC12, KAI-011 SC14 |
| M3-C11 | Resize is correct | Mid-stream resize and restore into other dimensions match an uninterrupted terminal | Fixture | KAI-007 SC10 |
| M3-C12 | Saturation loses nothing | Flood outruns the parser: reads pause at `ring_high`; model equals a reference after drain | Reference compare | KAI-007 SC11 |
| M3-C13 | Snapshots fit the budget | Serialize plus install at or under 500 ms at p95 over n = 300 runs at 200 by 2,000 on the macOS reference; bytes and memory recorded at 1, 10, 30 sessions | Timed on Mac16,8, quiet-state check passing | KAI-007 SC12 |
| M3-C14 | The promise is published | Every section 4 row has a tier; every guaranteed row has a passing test; each non-guaranteed row has a fixture showing its stated behavior | Trace table | KAI-007 SC13 |
| M3-C15 | No silent fallback | Forced failures return `unfaithful`; code search finds no ring-buffer substitute | Fault injection | KAI-007 SC14 |
| M3-C16 | Snapshots carry coordinates | Install then apply at the wrong `seq` or dimensions is rejected, 100% of trials | Contract test | KAI-007 SC15 |
| M3-C17 | Synchronized output survives | Active at the cut: mode restored in real xterm; test fails with restoration off | Fixture | KAI-007 SC16 |
| M3-C18 | Each added guarantee is real | ?25, ?1016, DECSC, charsets, DECSCUSR, ?12, and tab stops each have a fixture that fails with restoration off | Disable-and-fail tests | KAI-007 SC3, R3 |
| M3-C19 | Engine probe fails closed | A renamed private field fails `selfTest`, and every snapshot returns `probe_failed` | Mutated engine shim | KAI-007 SC14 |
| M3-C20 | Size cap holds | A truecolor-per-cell fixture stays at or under 8 MiB, with `scrollback_dropped_rows` stated | Fixture | KAI-007 R7 |
| M3-C21 | Cursor side effects are handled | Origin mode, pending wrap, and active margins: cursor and continuation match, each alone and combined | Fixture | KAI-007 SC4 |
| M3-C22 | Adapter hides the engine | Public types contain no `@xterm/*` type; an in-memory implementation passes the contract tests | Type check, contract suite | KAI-007 R1 |

### 12.1 Master plan gate map

No §1.1 cell names M3. M3 supports F1 and P2. §5.2's Reconnect row is refined by M3-C13 and KAI-010 SC6.

Outline 2.6's two gates run end to end through the real host, `kairos-term`, and `kairosd` (KAI-062). `conformance/terminal/flood-e2e.mjs` is §5.2's Output flood row: 1 and 30 flooding sessions with a fast, a slow, and a disconnecting reader. Every byte must sit in a final model equal to a reference parse, or behind an explicit `terminal.resync` (a host `stream.overrun` arrives as one), `E_SEQ_EXPIRED`, or snapshot reattach. It records `kairos-term` RSS against M3-C10 and the host footprint against G4, and an injected silent drop must fail it. `apps/desktop/test/live/m15-uikill-reconnect.mjs` is the Reconnect row on the Tauri app with this model (M15 §10).

| P2 clause | Section | Criterion |
|---|---|---|
| Snapshot install | 9 stage 4 | M3-C3 |
| Exactly-once tail | 9 stage 6 | M3-C9 |
| Tail cap and expiry | 9, 10 | M3-C9 |
| Lease fencing | 9 stage 8, [M2](m2-pty-host.md) section 7.5 | M2-C13. Takeover rules re-tested at outline 2.6. |
| No device replies during replay | 8 | M3-C8 |
| Slow viewers re-snapshot | 9 | M3-C9, M2-C12 |
| Hidden panes keep the model | 2 | M3-C10 |
| Capability set; mode 1006 is the named gate | 4 | M3-C6, M3-C14 |

## 13. Master plan trace

| Master plan M3 text | Section here |
|---|---|
| Purpose: bounded canonical state, faithful reattach | 1, 10 |
| Owns: one headless model per session, in the coordinator's worker | 2. **Moves to `kairos-term` under D1; AP-01 carries the amendment.** |
| Owns: snapshots | 2, 5, 6 |
| Owns: stream sequence numbers | [M2](m2-pty-host.md) section 8. **Moves to the host with AP-01.** |
| P2: live deltas flow from the model to the view | Live output flows from the ring to the client; the model is off the live path. **Change covered by AP-14.** |
| Owns: the reattach contract | 9 |
| Adapter over headless and serialize; engine stays replaceable | 3, 5.4 |
| Both marked experimental; accepted, gated risk | 5.4, 14 |
| Declared capability set | 4. **AP-03, AP-11.** |
| Snapshot and attach contract | 5, 6, 9 |
| Tail buffered with a hard cap | 9, 10 |
| Device responses disabled during replay; model sole source | 8. **AP-13.** |
| Writer lease with a fencing generation | 9 stage 8 |
| Adapter must restore mode 1006 | 4, 5.1 |
| Conformance corpus | M3-C1 |
| Gate: compare cell by cell | M3-C3 |
| If fidelity fails, repair first; never fall back silently | 7 |
| Failure: slow viewer re-snapshots | 9, 11 |
| Failure: parser saturation pauses reads | 9, 11 |
| Failure: hidden panes keep the model | 2 |
| MVP: supports F1, P2 | 12.1 |

## 14. Open questions

| Question | Owner | Gate |
|---|---|---|
| Does an item in the guaranteed tier fail in real `@xterm/xterm`? Moving it needs an amendment. | KAI-007 | SC13 |
| Does ConPTY's startup cursor query need a prompt model reply? With the model behind the host, a slow first reply could delay a Windows session. (**Not verified.**) | Phase P | `Phase P: P.3` |
| Experimental status of `@xterm/headless` and addon-serialize | KAI-004 and KAI-007 | SC4 pin re-verification; one-command rerun on a version bump |

## 15. Later-phase content

- **Windows and Linux fixtures.** `Phase P: P.3`.
- **Writer-lease takeover and audit.** Phase 2, outline 2.6.
- **Full P2 hardening at workload scale.** Phase 2, outline 2.6.
- **WebGL and renderer behavior.** Phase 3, M15.
- **Disk checkpoints of terminal state.** Deferred; they would store secrets from output at rest.
