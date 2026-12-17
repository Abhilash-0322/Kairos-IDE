# KAI-233: session recovery evidence (2026-12-16)

## Why sessions read `failed`

- **Refused resumes.** Codex and Kimi update themselves past the versions Kairos has reviewed. After an install closed and reopened the agents, the adapter refused those resumes, and kairosd stored `failed` / `launch_failed` though each conversation was intact: 4 Codex sessions on 2026-12-14, 7 Kimi resumes on 2026-12-11. The stored rows do not name the refusal's cause; the dates match the CLI updates.
- **A list that never reloaded.** On 2026-12-16 the app reconnected at 14:27:29.8, kairosd was ready at 14:27:33.8, and the app next subscribed at 14:40:41. A scratch kairosd answered `event.subscribe` with a retryable `E_NOT_READY` while recovering. In a reproduction on the real `ListModel`, the load failed, Play's re-read was skipped, and only the Cancel agent reply updated the row, which opened the terminal.
- **Launches that never started.** 34 on 2026-12-10 (the PTY host's open-file limit, fixed in `8f33ddad`) and 10 on 2026-12-06 and 07 (the 64-session cap). These stay `failed` and get Restart.

## Kimi 2.10 review

Installed `kimi` 2.10.0, bundle SHA256 `79689722e5d41b23d05fec4b566133e83f3a5a33a768a6c26ef0ee0459304391`.

- **Flags.** `--help` still lists `--session [id]`, `--yolo`, `--auto` and `-m`.
- **Resume, live in a scratch folder.** A first turn asked Kimi to remember a word. `kimi --session session_3c42a6d4-… --yolo` in a terminal showed that turn, answered with the word, wrote `permission.set_mode` `yolo`, and appended to the same `wire.jsonl`. No index row was added.
- **Status records.** 8 sessions created on 2.10.0 all carry wire protocol 1.5. Their `turn.ended` (169), `interaction.request` `approval` (5) and `interaction.resolved` (5) records have the fields the reader uses. The 2.9 reader read the scratch session's two turns with 0 problems.
- **Not seen live.** A question request, a user-tool request, and a failed, cancelled or blocked turn end.
