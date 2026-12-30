# KAI-219: Kairos context in Kimi launches

2026-12-30, macOS arm64. Kimi Code 2.11.1 (installed) and 2.12.0 (the vendor's native build, SHA-256 `91671eeb…5740`, checked against its release manifest and run from a scratch folder).

## Result

Kimi 2.12 agents get the Kairos context through `--agent-file <runtime folder>/kimi-agent.md`. The file is Kimi's default agent (`name: agent`, `${base_prompt}`) plus the text of `kairos-context.md`. Kimi's own prompt, tools, sub-agents and `AGENTS.md` files stay.

**Kimi 2.11 cannot take it.** Its interactive terminal ignores `--agent-file` and always starts the built-in agent. The vendor fixed this in 2.12.0 ([#6895](https://github.com/MoonshotAI/kimi-code/pull/6895), "`--agent` and `--agent-file` being ignored when starting the interactive terminal"). Kairos therefore passes the flag only on 2.12 and says so on any other version.

## Checks

| Check | 2.11.1 | 2.12.0 |
|---|---|---|
| Print mode (`-p`), real model: marker and last line of a long context | present | not run |
| Interactive terminal, stub model: marker and last line of a 110 KB context in the request | **absent** | present, once |
| Tools offered with and without the flag (stub) | not compared | identical |
| Launch by a throwaway kairosd, real model | **no Kairos fact known** | task key, agent ID and all three facts quoted |
| `kairos-context.md` verbatim in the saved system prompt | 0 times | 1 time |
| Repository `AGENTS.md` rule still known | yes | yes |
| Resume with `--session` | continues; still no context | continues; each fact appears once |
| Worktree `git status` after launch | clean | clean |

The kairosd runs used launchd's environment (`PATH=/usr/bin:/bin:/usr/sbin:/sbin`), a scratch support folder and a scratch repository. The prompt asked for the task key, agent ID, facts and repository rule from the instructions only, without tools. The 2.12.0 reply:

```text
- Kairos task key: QA-1
- User fact: User marker UMARK-5521
- Project fact: Project marker PMARK-6632
- Task fact: Task marker TMARK-7743
- Repo rule: REPO-MARK-77
system prompt holds kairos-context.md verbatim: true times: 1
```

After `kairos session terminate` and `kairos session resume`, the same conversation continued with one `profile.bind` record, and the model counted each fact once.

## Limits

- **A resume keeps the first launch's context.** Kimi refuses `--agent-file` beside `--session` and restores the saved system prompt, so changed facts do not reach a resumed agent. There is no stale second copy. A conversation that began without the context stays without it; the launch notice says which case applies.
- **`${base_prompt}` in the context** is the one text Kimi would expand, so Kairos writes it as `$ {base_prompt}`. Other `${name}` text arrives unchanged.
- **A launch with its own `--agent`, `--agent-file` or session option** keeps that choice and gets no context.
- `--add-dir` was rejected: Kimi lists the folder but does not load its `AGENTS.md`. Hooks, plugins and `SYSTEM.md` live only in Kimi's home, so using them would write the user's settings or move the login.

## User files

Kairos wrote nothing in the worktree or Kimi's home. In the first 2.12.0 run Kimi itself rewrote `config.toml` (24 bytes longer) at start. Both versions refresh the account's model list then, and the growth equals one new " (Retiring …)" label; the old file was not kept, so this is inferred. The repeat run left `config.toml`, `AGENTS.md` and `tui.toml` byte-identical.
