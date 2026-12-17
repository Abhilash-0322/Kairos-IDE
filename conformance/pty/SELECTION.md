# PTY host selection (KAI-006 SC13)

**Decision: Rust/portable-pty 0.9.0 is the PTY host.** The maintainer signed it off on 2026-11-12, about 21:10 EST, as relayed by KAI-012 and logged in KAI-012's agent log at 02:08Z on 2026-11-13. The selection is provisional on macOS. Phase P (P.2) reconfirms it on Windows and Linux, and a ConPTY failure can reopen it.

## The rule (master plan §9, task SC13, verbatim)

Choose Node unless Rust passes a required gate that Node fails. A tie favors less integration code.

## Why Rust

**G4 decides it.** G4 caps host memory at 200 MiB while 30 sessions flood output for 10 minutes. On the same suite commit (`7fa7527`), on AC power with no sleep:

- **Rust passes 3/3:** max RSS 92.3 to 92.5 MiB.
- **Node fails 3/3:** max RSS 452 to 456 MiB.

No other required gate separates the candidates. The table below shows every gate.

## Gate table: macOS 26 (Darwin 25.6.0), arm64, Mac16,8

Node ran on node-pty 1.2.0-beta.18 from amendment 1A onward, and on 1.1.0 before it. Rust is KAI-019's host. "Pass 3/3" means three recorded runs under `benchmarks/results/pty-conformance/`, all on AC power with no sleep.

| Gate | Node | Rust | Separates? |
|---|---|---|---|
| G1 functional (SC2) | 125/125 (`7fa7527` and later); `ci:local` passes on each milestone | 125/125 on suite `7fa7527`. The keeper host fails SP-09 by design until it merges the SP-09 amendment (`4a5f0ae`) | No |
| G2 repeat ×20 (SC5) | **Pass** 20/20 on `7fa7527` | **Fail** on `f40d05e`: run 13 failed EX-08, the macOS exit kilobyte. Rerun on the keeper host is scheduled 2026-11-12 night (KAI-019) | Not under the rule: the failure is the shared kernel loss (see G14) |
| G3 exit payloads (SC6) | **Pass** 3/3 on `fc0cd7b` (node-pty beta.18); was blocked on 1.1.0 | **Pass** 3/3 on `c0a2a60` | No |
| **G4 flood memory (SC7)** | **Fail** 0/3: 452 to 456 MiB vs 200 MiB cap. Tuned V8 flags (experiment only) still reached 234 MiB | **Pass** 3/3: 92.3 to 92.5 MiB | **Yes: Rust passes, Node fails** |
| G5 echo p95 (SC8) | Quiet-window run, 2026-11-12 night (`TIMING.md`) | Same | Not yet measured |
| G6 cancellation p99 (SC9) | Same | Same | Not yet measured |
| G7 leaks (SC10) | **Pass** 3/3 on `fc0cd7b` (beta.18: 21→21 descriptors). Failed on 1.1.0, which leaked 3 descriptors per session | **Pass** 3/3 on `c0a2a60` | No |
| G8 backpressure (SC15) | **Pass** 3/3 on `4f79f23` | **Pass** 3/3 on `c0a2a60` | No |
| G9 driver death (SC16) | **Pass** 3/3 | **Pass** 3/3 | No |
| G10 ordering | **Pass** 3/3 on `7fa7527` | **Pass** 3/3 on `f41d37e` | No |
| G11 slow viewer | **Pass** 3/3 | **Pass** 3/3 | No |
| G12 fencing | **Pass** 3/3 | **Pass** 3/3 | No |
| G13 input bound | **Pass** 3/3 | **Pass** 3/3 | No |
| G14 exit flags (M2-C22) | Fail before rule G+E: 1/200 untruthful on `7fa7527`. With rule E (`3cd49c8`), a paused exit reports `null`. EX-08: exit suite 12/12. No gate rerun: Node is not selected | Fail 1 of 2 runs on `c0a2a60`. Keeper host `4278a89`: run 1 **pass**, 0 untruthful. Runs 2 and 3 scheduled 2026-11-12 night | No: the same macOS kernel loss hit both hosts; rule G+E fixes both |
| G15 node-pty thread | Guard on; zero violations | Exempt | n/a |
| G16 suite can fail (SC4) | 5/5 faults caught | Pending (KAI-019) | n/a |

## The exit kilobyte (G14, M2-C22)

On macOS, when the session leader exits, the kernel sends SIGHUP and waits for the master to be read. It then revokes the terminal. The revoke's close waits 0.6 s and discards whatever is still queued (XNU `xnu-12377.121.6`, `kern_exit.c`, `tty_dev.c` `ptsclose`, `tty.c` `ttylclose`).

A host that has paused reads under rule F2 loses up to 1 KiB and still sees a clean EOF. Python with no host reproduces it.

The maintainer approved rule G+E (M2 §7.3 rule 4, §7.6 rule 4):

- **Rust (G):** a host-owned keeper leads each session. The host releases it only after verifying that no session process is running and the output queue is empty. So `true` is verified.
- **Node (E):** `null` after any F2 pause, because node-pty cannot read TIOCOUTQ.

Full record: KAI-006 task evidence `amendment-request-m2-c22.md`; KAI-019 `evidence/exit-loss/proposal-session-keeper.md`.

## Integration facts

| Fact | Node | Rust |
|---|---|---|
| New dependencies | None; node-pty pin moved to 1.2.0-beta.18 (amendment 1A) | serde_json, sha2, libc (KAI-019 approvals) |
| Process tree walk | `ps`, one shared snapshot per 25 ms | Native `proc_listallpids` and `proc_pidinfo` (`ps` took 10 to 13 s per walk under load) |
| Environment exactness | Exact | Exact: spawns on the slave tty itself, because portable-pty's `CommandBuilder` adds `SHELL` |
| Verified exit flag | Not possible without a compiled helper | Keeper: about 155 lines plus 173 other host lines (KAI-019 count) |
| Integration code size (R9) | Quiet-window run 2026-11-12 night | Same |

## Equal tuning effort

- **Node got:**
  - read coalescing;
  - a shared `ps` snapshot;
  - V8 heap flags as an experiment (G4 still failed at 234 MiB);
  - the node-pty 1.2.0-beta.18 pin.
- **Rust got:**
  - a native process table;
  - direct slave-tty spawn;
  - a bounded reader queue of 128 KiB per session. Before it, Rust G4 reached 913 MiB.
- **Both got:** the same retention fix for rule O4 (ST-14) and the same G14 investigation.

## Not yet measured

- **Timing gates and R9:** G5, G6 and R9 run in the 2026-11-12 quiet window (`TIMING.md`). They feed the record, not this decision. G4 alone meets the rule's condition, and a timing result cannot make Node pass G4.
- **Open Rust items (KAI-019), as of 2026-11-15:**
  - G14 ×3 passes on keeper host `c08818b` (KAI-019 report, not rerun by KAI-006). The functional suite passes 125/125 on `b684174`, including the amended SP-09.
  - G2 has not passed on the keeper host yet.
  - G4 ran on `f41d37e`, before the keeper. `flood-memory.mjs` samples only the host pid, so keeper RSS (about 1 to 2 MB per session) is not counted. A rerun that counts keepers is owed.
  - G5, G6 and G16 are pending.
- **Suite commits differ by gate.** GATES §1 expects one suite commit per comparison.
  - Node G8 to G13 ran on `4f79f23`; Rust's ran on `c0a2a60`.
  - G10 ran on `7fa7527` (Node) and `f41d37e` (Rust).
  - None of these gates separates the hosts, so the verdict does not depend on it.
- **G10 harness change:** `3b276ae` made G10's ordering check incremental (it drains streams every 200 ms instead of holding them all). It also raised the per-session exit wait from 20 s to 60 s. No pass criterion or GATES threshold changed. The GATES change log now records it (2026-11-15 row).
