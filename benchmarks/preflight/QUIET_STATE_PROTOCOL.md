# Mac16,8 quiet-state protocol

**What:** the state the macOS reference machine must be in before a Kairos measurement counts, and the check that enforces it.
**Why:** Mac16,8 is also the operator's working machine and runs Focus Queue agents. A budget measured beside them measures the agents (KAI-003 SC4).
**How:** follow the steps, then launch the benchmark through `mac_quiet_preflight.py`. It refuses to start the benchmark unless every check passes, and it re-checks afterward.

Every threshold is `[Proposed]`. They live in `mac16-8-policy.json`. Change one only with a logged reason in the KAI-003 agent log.

## Run it

From Terminal.app, or over SSH, at the repository root:

```sh
python3 benchmarks/preflight/mac_quiet_preflight.py --report result-preflight.json -- <benchmark command>
```

Leave out `-- <benchmark command>` to check without measuring.

| Exit | Meaning |
|---|---|
| 0 | Quiet (with a command: the command also exited 0) |
| 1 | Refused: the state is wrong. The command did not run. |
| 2 | Refused: a probe failed, so the state is unknown. The command did not run. |
| 3 | The command ran, but the post-run check failed. Discard the result. |
| other | With a command: the command's own exit code, after a clean post-run check |

The check only reads state. It never changes a setting or stops a process. Keep the JSON report with the result: it carries commit, OS build, hardware, and power mode.

## Enter the quiet state

Run these in order. Allow about 15 minutes, mostly for Spotlight and load to settle.

1. **Stop agents.** Let each agent reach a safe stopping point, stop it, then quit Focus Queue. Confirm that no `tmux`, `claude`, `codex`, `kimi`, or `caffeinate` process remains. Not verified: whether Focus Queue resumes every saved session cleanly after this.
2. **Close apps.** Quit every app except Finder and Terminal, including menu-bar apps such as Raycast and BetterDisplay.
3. **Connect AC power.** Keep the adapter connected. Charge to at least 80% first.
4. **Fix the energy mode.** System Settings > Battery > Energy Mode > On Power Adapter: Automatic.
5. **Hold the display on.** Set "Turn display off on power adapter" to Never. Prevent automatic sleep on power adapter.
6. **Fix the display.** Disconnect external displays. Set the built-in display to 60 Hertz at default scaling (1512 x 982), and turn off automatic brightness.
7. **Wait.** Let Spotlight, Time Machine, and the 1-minute load settle.
8. **Set the manual items below.**
9. **Launch through the check.** Do not touch the machine until the run ends.

## What the check enforces

| Area | Check | Requires |
|---|---|---|
| Machine | `hardware_model` | `Mac16,8` |
| Power | `ac_power`, `battery_level` | AC adapter; at least 80% |
| Energy | `energy_mode`, `display_sleep`, `system_sleep` | `powermode` 0; display sleep Never or at least 60 min; system sleep 0 |
| Display | `display_count`, `display_mode`, `auto_brightness` | one display; built-in 1512 x 982 at 60 Hz; auto-brightness off |
| Apps | `foreground_apps`, `third_party_agents` | only Finder and Terminal; no non-Apple background app |
| Agents | `agent_processes` | no agent, tmux, caffeinate, or Focus Queue process |
| System | `backup_idle`, `thermal`, `memory_free`, `swap_used` | no Time Machine; no thermal limit; at least 40% memory free; at most 512 MB swap |
| Calm | `cpu_idle`, `load_average`, `spotlight_idle`, `hot_processes` | at least 95% idle over 10 s; load at most 2.0; Spotlight at most 5% of a core; no process above 15% of a core |

A failed probe counts as refusal, and so does output a parser does not recognize. App rules are allowlists, so an app nobody anticipated also refuses.

The post-run check repeats everything except the Calm row, which the benchmark itself disturbs. It proves nothing was opened or changed during the run. Quit the app under test before the benchmark command exits, or the post-run check fails.

## Why these values

- **Automatic, not High Power.** This machine normally runs High Power on AC. Automatic is the macOS default, so results describe a typical operator. It also pairs with the default balanced plan on Windows and Linux. A budget should not pass only on a boosted mode.
- **Built-in display.** It needs no cable and a stranger can reproduce it. Today it runs at 120 Hz, and §5.2 requires 60 Hz. One external runs at 50 Hz, so the current three-display setup cannot meet the method.
- **Finder and Terminal only.** Terminal launches the run; Finder cannot be quit in normal use.
- **`caffeinate` is forbidden.** Agents hold it, so it signals live work. Step 5 replaces its only legitimate use here.

## Manual items the check cannot see

Confirm these by hand. They are not automated:

- Focus mode on, so notifications cannot interrupt the run.
- Display brightness at a fixed, recorded level.
- True Tone and Night Shift off.
- Automatic macOS updates held for the measurement window (R3). The report records the OS build, so compare it against the baseline.
- Nobody touches the keyboard or trackpad during the run.

## Status of the demonstrations

- **Refusal: demonstrated 2026-11-06** on the live machine with agents running. Evidence: `sc4-refusal-2026-11-06.json` in the KAI-003 evidence folder.
- **Pass: not demonstrated.** It needs a quiet machine, and SC4 stays open until it exists. `test_mac_quiet_preflight.py` proves the rules on a synthetic snapshot only, which does not count.
- **Not exercised on real hardware:** every setting in its required position. The `auto_brightness` probe has only been read in the On state. It accepts `spdisplays_no` as Off, which is unconfirmed. If macOS reports Off another way, the check refuses with exit 2, and the parser needs that value added.

To close SC4, enter the quiet state and run:

```sh
python3 benchmarks/preflight/mac_quiet_preflight.py --report sc4-pass.json -- /usr/bin/true
```

Expected: `QUIET [pre]`, `QUIET [post]`, exit 0. Save `sc4-pass.json` to the KAI-003 evidence folder.

Exclusive access between measurement jobs (SC10) is separate and not covered here.
