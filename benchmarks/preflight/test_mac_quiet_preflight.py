"""Rule tests for the quiet-state check. Run: python3 -m unittest from this folder.

The compliant snapshot below is synthetic. It proves the rules can pass; it is
not the SC4 passing demonstration, which needs a real quiet machine.
"""
import copy
import json
import os
import unittest

import mac_quiet_preflight as q

with open(q.DEFAULT_POLICY) as handle:
    POLICY = json.load(handle)

def proc(command, pid=9, cpu=0.0, name=None):
    return {"pid": pid, "cpu": cpu, "command": command,
            "name": name or os.path.basename(command.split()[0])}


QUIET = {
    "probe_errors": {},
    "hardware_model": "Mac16,8", "os_version": "26.6.2", "os_build": "25G83",
    "power_source": "AC Power", "battery_percent": 100,
    "pmset": {"powermode": 0, "displaysleep": 0, "sleep": 0},
    "displays": [{"builtin": True, "width": 1512, "height": 982, "refresh_hz": 60.0}],
    "auto_brightness": False,
    "apps": [{"name": "Finder", "bundle": "com.apple.finder", "type": "Foreground"},
             {"name": "Terminal", "bundle": "com.apple.Terminal", "type": "Foreground"},
             {"name": "Dock", "bundle": "com.apple.dock", "type": "UIElement"}],
    "processes": [proc("/sbin/launchd", pid=1, cpu=0.1)],
    "backup_running": False, "memory_free_percent": 70, "swap_used_mb": 0.0,
    "thermal_limited": False, "load1": 0.6, "cpu_idle_percent": 98.0,
}


def failed(snap, phase="pre"):
    checks = q.evaluate(snap, POLICY, phase, self_pid=-1)
    return {c["id"] for c in checks if c["status"] != "pass"}


def changed(**fields):
    snap = copy.deepcopy(QUIET)
    snap.update(fields)
    return snap


class Rules(unittest.TestCase):
    def test_compliant_snapshot_passes(self):
        self.assertEqual(failed(QUIET), set())

    def test_each_violation_refuses_on_its_own_check(self):
        cases = {
            "hardware_model": {"hardware_model": "Mac15,3"},
            "ac_power": {"power_source": "Battery Power"},
            "battery_level": {"battery_percent": 16},
            "energy_mode": {"pmset": {"powermode": 2, "displaysleep": 0, "sleep": 0}},
            "display_sleep": {"pmset": {"powermode": 0, "displaysleep": 10, "sleep": 0}},
            "system_sleep": {"pmset": {"powermode": 0, "displaysleep": 0, "sleep": 1}},
            "auto_brightness": {"auto_brightness": True},
            "backup_idle": {"backup_running": True},
            "thermal": {"thermal_limited": True},
            "memory_free": {"memory_free_percent": 20},
            "swap_used": {"swap_used_mb": 900.0},
            "cpu_idle": {"cpu_idle_percent": 70.0},
            "load_average": {"load1": 15.9},
        }
        for check_id, fields in cases.items():
            with self.subTest(check_id):
                self.assertEqual(failed(changed(**fields)), {check_id})

    def test_120hz_builtin_refuses(self):
        snap = changed(displays=[{"builtin": True, "width": 1512, "height": 982,
                                  "refresh_hz": 120.0}])
        self.assertEqual(failed(snap), {"display_mode"})

    def test_external_display_refuses(self):
        snap = copy.deepcopy(QUIET)
        snap["displays"].append({"builtin": False, "width": 1440, "height": 2560,
                                 "refresh_hz": 50.0})
        self.assertEqual(failed(snap), {"display_count"})

    def test_unknown_foreground_app_refuses(self):
        snap = copy.deepcopy(QUIET)
        snap["apps"].append({"name": "Some New App", "bundle": "x.y", "type": "Foreground"})
        self.assertEqual(failed(snap), {"foreground_apps"})

    def test_apple_foreground_app_outside_allowlist_refuses(self):
        snap = copy.deepcopy(QUIET)
        snap["apps"].append({"name": "Messages", "bundle": "com.apple.MobileSMS",
                             "type": "Foreground"})
        self.assertEqual(failed(snap), {"foreground_apps"})

    def test_third_party_menu_bar_app_refuses(self):
        snap = copy.deepcopy(QUIET)
        snap["apps"].append({"name": "Raycast", "bundle": "com.raycast.macos",
                             "type": "UIElement"})
        self.assertEqual(failed(snap), {"third_party_agents"})

    def test_agents_are_detected_however_launched(self):
        commands = ["claude --model x", "/opt/homebrew/bin/tmux -f conf",
                    "/usr/bin/caffeinate -i -t 300", "kimi-code",
                    "/opt/homebrew/bin/node /usr/lib/codex --yolo",
                    "/Applications/Claude.app/Contents/Helpers/chrome-native-host x"]
        for command in commands:
            with self.subTest(command):
                snap = copy.deepcopy(QUIET)
                snap["processes"].append(proc(command))
                self.assertEqual(failed(snap), {"agent_processes"})

    def test_paths_containing_agent_names_do_not_false_positive(self):
        snap = copy.deepcopy(QUIET)
        snap["processes"].append(proc("/tmp/claude-503/bin/helper --x"))
        self.assertEqual(failed(snap), set())

    def test_report_never_echoes_process_arguments(self):
        snap = copy.deepcopy(QUIET)
        for command in ("/bin/claude --token s3cret", "/bin/claude s3cret",
                        "/bin/bash /tmp/fake-claude run s3cret /bin/claude "):
            snap["processes"].append(proc(command))
        report = q.build_report(POLICY, "pre", snap, q.evaluate(snap, POLICY, "pre", -1))
        self.assertIn("agent_processes", report["failed"])
        self.assertNotIn("s3cret", json.dumps(report))

    def test_spotlight_and_hot_process_refuse(self):
        snap = copy.deepcopy(QUIET)
        snap["processes"].append(proc("/x/Support/mdworker_shared -s", cpu=12.0))
        self.assertEqual(failed(snap), {"spotlight_idle"})
        snap = copy.deepcopy(QUIET)
        snap["processes"].append(proc("/usr/bin/unknownd", cpu=40.0))
        self.assertEqual(failed(snap), {"hot_processes"})

    def test_post_phase_ignores_calm_checks_but_not_state(self):
        busy = changed(cpu_idle_percent=None, load1=15.0)
        self.assertEqual(failed(busy, "post"), set())
        moved = changed(power_source="Battery Power", cpu_idle_percent=None)
        self.assertEqual(failed(moved, "post"), {"ac_power"})


class FailClosed(unittest.TestCase):
    def test_failed_probe_refuses_with_probe_exit_code(self):
        for key in ("displays", "apps", "processes", "pmset", "cpu_idle_percent"):
            with self.subTest(key):
                checks = q.evaluate(changed(**{key: None}), POLICY, "pre", -1)
                self.assertEqual(q.verdict(checks)[0], q.EXIT_PROBE_FAILED)

    def test_collect_records_probe_exception_as_refusal(self):
        real = q.sh

        def broken(*argv, **kwargs):
            raise RuntimeError("probe down")

        q.sh = broken
        try:
            snap = q.collect(POLICY, "pre")
        finally:
            q.sh = real
        self.assertIsNone(snap["hardware_model"])
        self.assertIn("hardware_model", snap["probe_errors"])


class UnrecognizedProbeOutput(unittest.TestCase):
    """Output a parser cannot recognize must refuse, never read as quiet."""

    def collect_with(self, **outputs):
        real = q.sh

        def fake(*argv, **kwargs):
            return outputs.get(argv[0], "")

        q.sh = fake
        try:
            return q.collect(POLICY, "pre")
        finally:
            q.sh = real

    def assert_refuses(self, key, snap):
        self.assertIsNone(snap[key])
        self.assertIn(key, snap["probe_errors"])
        checks = q.evaluate(changed(**{key: None}), POLICY, "pre", -1)
        self.assertEqual(q.verdict(checks)[0], q.EXIT_PROBE_FAILED)

    def test_malformed_or_empty_app_listing_refuses(self):
        for text in ("", "unexpected output"):
            with self.subTest(text):
                self.assert_refuses("apps", self.collect_with(lsappinfo=text))

    def test_app_entry_without_a_type_refuses(self):
        with self.assertRaises(ValueError):
            q.parse_lsappinfo('1) "Mystery" ASN:0x0-0x1: \n    bundleID="x.y"\n')

    def test_malformed_or_empty_ps_listing_refuses(self):
        for text in ("", "unexpected"):
            with self.subTest(text):
                self.assert_refuses("processes", self.collect_with(ps=text))

    def test_unrecognized_thermal_output_refuses(self):
        for text in ("", "new format"):
            with self.subTest(text):
                self.assert_refuses("thermal_limited", self.collect_with(pmset=text))

    def test_missing_or_unknown_brightness_refuses(self):
        for value in (None, "", "spdisplays_maybe"):
            with self.subTest(value):
                with self.assertRaises(ValueError):
                    q.parse_auto_brightness(value)
        self.assertTrue(q.parse_auto_brightness("spdisplays_yes"))
        self.assertFalse(q.parse_auto_brightness("spdisplays_no"))

    def test_brightness_field_missing_from_profiler_refuses(self):
        payload = json.dumps({"SPDisplaysDataType": [{"spdisplays_ndrvs": [
            {"spdisplays_connection_type": "spdisplays_internal"}]}]})
        self.assert_refuses("auto_brightness",
                            self.collect_with(system_profiler=payload))


class GuardedRun(unittest.TestCase):
    def setUp(self):
        self.ran = []

    def runner(self, command):
        self.ran.append(command)
        return 7

    def test_refusal_never_runs_the_command(self):
        code, reports = q.guarded_run(
            POLICY, ["bench"], lambda p, ph: changed(load1=15.0), self.runner)
        self.assertEqual((code, self.ran, len(reports)), (q.EXIT_REFUSED, [], 1))

    def test_quiet_run_returns_the_command_exit_code(self):
        code, reports = q.guarded_run(
            POLICY, ["bench"], lambda p, ph: copy.deepcopy(QUIET), self.runner)
        self.assertEqual((code, self.ran, len(reports)), (7, [["bench"]], 2))

    def test_disturbance_during_the_run_invalidates_it(self):
        def collector(policy, phase):
            return copy.deepcopy(QUIET) if phase == "pre" else changed(power_source="Battery Power")

        code, _ = q.guarded_run(POLICY, ["bench"], collector, self.runner)
        self.assertEqual(code, q.EXIT_RUN_INVALID)


class Parsers(unittest.TestCase):
    def test_live_pmset_reads_only_integers_it_knows(self):
        text = (" sleep                0 (sleep prevented by bluetoothd)\n"
                " displaysleep         10 (display sleep prevented by OBS)\n"
                " powermode            2\n disksleep            10\n")
        self.assertEqual(q.parse_live_pmset(text),
                         {"sleep": 0, "displaysleep": 10, "powermode": 2})

    def test_ps_names_come_from_comm_not_arguments(self):
        rows = q.parse_ps(
            "  12   1.5 /Applications/Claude.app/Helpers/host chrome-extension://abc/\n"
            "  13   0.0 /bin/bash /tmp/fake-claude.sh run-session\n"
            "  14   0.0 /bin/gone now\n",
            "  12 /Applications/Claude.app/Helpers/host\n  13 /bin/bash\n")
        self.assertEqual([r["name"] for r in rows], ["host", "bash", "exited"])
        self.assertEqual(rows[0]["cpu"], 1.5)

    def test_top_uses_last_sample(self):
        text = ("CPU usage: 15.92% user, 13.56% sys, 70.50% idle \n"
                "CPU usage: 24.38% user, 8.41% sys, 67.19% idle \n")
        self.assertEqual(q.parse_top_idle(text), 67.19)

    def test_lsappinfo(self):
        text = ('58) "WezTerm" ASN:0x0-0x146146: (in front)\n'
                '    bundleID="com.github.wez.wezterm"\n'
                '    pid = 32261 type="Foreground" flavor=3\n'
                ' 3) "universalaccessd" ASN:0x0-0x8008: \n    bundleID=[ NULL ] \n'
                '    pid = 628 !signalled type="BackgroundOnly" flavor=3\n')
        self.assertEqual(q.parse_lsappinfo(text), [
            {"name": "WezTerm", "bundle": "com.github.wez.wezterm", "type": "Foreground"},
            {"name": "universalaccessd", "bundle": None, "type": "BackgroundOnly"}])

    def test_thermal_notes_are_not_limits(self):
        text = "Note: No thermal warning level has been recorded\n"
        self.assertFalse(q.parse_thermal_limited(text))
        self.assertTrue(q.parse_thermal_limited("CPU_Speed_Limit = 80\n"))

    def test_battery_and_power(self):
        text = ("Now drawing from 'AC Power'\n"
                " -InternalBattery-0 (id=1)\t16%; charging; (no estimate) present: true\n")
        self.assertEqual(q.parse_power_source(text), "AC Power")
        self.assertEqual(q.parse_battery_percent(text), 16)


if __name__ == "__main__":
    unittest.main()
