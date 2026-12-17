#!/usr/bin/env python3
"""Refuse to measure on Mac16,8 unless the machine is in its quiet state.

Implements the check in QUIET_STATE_PROTOCOL.md (KAI-003 SC4). It only reads
machine state; it never changes a setting or stops a process.

    mac_quiet_preflight.py                     check only
    mac_quiet_preflight.py -- <command...>     run <command> only if quiet,
                                               then re-check after it exits

Exit codes: 0 quiet, 1 refused, 2 refused because a probe failed,
3 the command ran but the post-run check failed, so its result is invalid.
With a command, a clean run returns the command's own exit code.

Standard library only, Python 3.9+. Probes that fail count as refusal.
"""
import argparse
import ctypes
import datetime
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_POLICY = os.path.join(HERE, "mac16-8-policy.json")
SPOTLIGHT = {"mds", "mds_stores", "mdworker", "mdworker_shared", "mdsync"}
# Checks that a benchmark legitimately disturbs, so the post-run pass skips them.
CALM_ONLY = {"cpu_idle", "load_average", "spotlight_idle", "hot_processes"}
EXIT_QUIET, EXIT_REFUSED, EXIT_PROBE_FAILED, EXIT_RUN_INVALID = 0, 1, 2, 3


def sh(*argv, timeout=60):
    done = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    if done.returncode != 0:
        raise RuntimeError("%s exited %d" % (argv[0], done.returncode))
    return done.stdout


# Parsers are pure so tests can feed them captured output.

def parse_power_source(text):
    match = re.search(r"Now drawing from '([^']+)'", text)
    return match.group(1) if match else None


def parse_battery_percent(text):
    match = re.search(r"(\d+)%;", text)
    return int(match.group(1)) if match else None


def parse_live_pmset(text):
    """Return integer settings from the 'Currently in use' block of pmset -g."""
    values = {}
    for line in text.splitlines():
        match = re.match(r"\s*(powermode|displaysleep|sleep)\s+(\d+)", line)
        if match:
            values[match.group(1)] = int(match.group(2))
    return values


def parse_top_idle(text):
    """Return idle percent from the last top sample; the first is since boot."""
    found = re.findall(r"CPU usage:.*?([\d.]+)% idle", text)
    return float(found[-1]) if found else None


def parse_load1(text):
    match = re.search(r"\{\s*([\d.]+)", text)
    return float(match.group(1)) if match else None


def parse_swap_used_mb(text):
    match = re.search(r"used\s*=\s*([\d.]+)M", text)
    return float(match.group(1)) if match else None


def parse_memory_free(text):
    match = re.search(r"free percentage:\s*(\d+)%", text)
    return int(match.group(1)) if match else None


def parse_backup_running(text):
    match = re.search(r"Running\s*=\s*(\d)", text)
    return match.group(1) == "1" if match else None


def parse_thermal_limited(text):
    """True only when pmset reports an active thermal or speed limit."""
    if not re.search(r"thermal warning level|CPU_Speed_Limit", text, re.I):
        raise ValueError("unrecognized pmset -g therm output")
    limits = [int(v) for v in re.findall(r"CPU_Speed_Limit\s*=\s*(\d+)", text)]
    warned = re.search(r"thermal warning level:? *(?!has been)\S", text, re.I)
    return any(v < 100 for v in limits) or bool(warned)


def parse_lsappinfo(text):
    """Return [{name, bundle, type}] from `lsappinfo list`."""
    apps, current = [], None
    for line in text.splitlines():
        header = re.match(r'\s*\d+\) "(.*?)" ASN:', line)
        if header:
            current = {"name": header.group(1), "bundle": None, "type": None}
            apps.append(current)
        elif current is not None:
            bundle = re.search(r'bundleID="([^"]+)"', line)
            kind = re.search(r'type="([^"]+)"', line)
            if bundle:
                current["bundle"] = bundle.group(1)
            if kind:
                current["type"] = kind.group(1)
    if not apps or any(app["type"] is None for app in apps):
        raise ValueError("unrecognized lsappinfo output")
    return apps


def parse_ps(command_text, name_text):
    """Return [{pid, cpu, command, name}] from two ps listings.

    `command` feeds pattern matching only. `name` is the executable's basename
    from `ps -o comm=`, so reports never echo arguments, which can hold secrets.
    """
    names = {}
    for line in name_text.splitlines():
        parts = line.split(None, 1)
        if len(parts) == 2:
            names[int(parts[0])] = os.path.basename(parts[1].strip())
    rows = []
    for line in command_text.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3:
            pid = int(parts[0])
            rows.append({"pid": pid, "cpu": float(parts[1]), "command": parts[2],
                         "name": names.get(pid, "exited")})
    if not rows or not names:
        raise ValueError("unrecognized ps output")
    return rows


def read_displays():
    """Read active display modes through CoreGraphics; no permission needed."""
    cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
    cg.CGDisplayCopyDisplayMode.restype = ctypes.c_void_p
    cg.CGDisplayCopyDisplayMode.argtypes = [ctypes.c_uint32]
    cg.CGDisplayModeGetRefreshRate.restype = ctypes.c_double
    cg.CGDisplayModeGetRefreshRate.argtypes = [ctypes.c_void_p]
    cg.CGDisplayModeGetWidth.restype = ctypes.c_size_t
    cg.CGDisplayModeGetWidth.argtypes = [ctypes.c_void_p]
    cg.CGDisplayModeGetHeight.restype = ctypes.c_size_t
    cg.CGDisplayModeGetHeight.argtypes = [ctypes.c_void_p]
    cg.CGDisplayModeRelease.argtypes = [ctypes.c_void_p]
    ids, count = (ctypes.c_uint32 * 16)(), ctypes.c_uint32()
    if cg.CGGetActiveDisplayList(16, ids, ctypes.byref(count)) != 0:
        raise RuntimeError("CGGetActiveDisplayList failed")
    displays = []
    for index in range(count.value):
        mode = cg.CGDisplayCopyDisplayMode(ids[index])
        if not mode:
            raise RuntimeError("no mode for display %d" % ids[index])
        displays.append({
            "builtin": bool(cg.CGDisplayIsBuiltin(ids[index])),
            "width": cg.CGDisplayModeGetWidth(mode),
            "height": cg.CGDisplayModeGetHeight(mode),
            "refresh_hz": round(cg.CGDisplayModeGetRefreshRate(mode), 2),
        })
        cg.CGDisplayModeRelease(mode)
    return displays


def parse_auto_brightness(value):
    """Accept only the two known values; anything else is an unknown state."""
    known = {"spdisplays_yes": True, "spdisplays_no": False}
    if value not in known:
        raise ValueError("unrecognized auto-brightness value: %r" % (value,))
    return known[value]


def read_auto_brightness():
    data = json.loads(sh("system_profiler", "SPDisplaysDataType", "-json"))
    for gpu in data.get("SPDisplaysDataType", []):
        for display in gpu.get("spdisplays_ndrvs", []):
            if display.get("spdisplays_connection_type") == "spdisplays_internal":
                return parse_auto_brightness(display.get("spdisplays_ambient_brightness"))
    raise RuntimeError("no built-in display reported")


def collect(policy, phase):
    """Probe the machine. A failed probe stores None and records the reason."""
    errors = {}
    snap = {"probe_errors": errors}

    def probe(key, read):
        try:
            snap[key] = read()
        except Exception as error:  # fail closed on anything unexpected
            snap[key] = None
            errors[key] = "%s: %s" % (type(error).__name__, error)

    sample = str(policy["calm"]["cpu_sample_seconds"])
    probe("hardware_model", lambda: sh("sysctl", "-n", "hw.model").strip())
    probe("os_version", lambda: sh("sw_vers", "-productVersion").strip())
    probe("os_build", lambda: sh("sw_vers", "-buildVersion").strip())
    probe("power_source", lambda: parse_power_source(sh("pmset", "-g", "batt")))
    probe("battery_percent", lambda: parse_battery_percent(sh("pmset", "-g", "batt")))
    probe("pmset", lambda: parse_live_pmset(sh("pmset", "-g")))
    probe("displays", read_displays)
    probe("auto_brightness", read_auto_brightness)
    probe("apps", lambda: parse_lsappinfo(sh("lsappinfo", "list")))
    probe("processes", lambda: parse_ps(
        sh("ps", "-axo", "pid=,pcpu=,command="), sh("ps", "-axo", "pid=,comm=")))
    probe("backup_running", lambda: parse_backup_running(sh("tmutil", "status")))
    probe("memory_free_percent", lambda: parse_memory_free(sh("memory_pressure", "-Q")))
    probe("swap_used_mb", lambda: parse_swap_used_mb(sh("sysctl", "vm.swapusage")))
    probe("thermal_limited", lambda: parse_thermal_limited(sh("pmset", "-g", "therm")))
    probe("load1", lambda: parse_load1(sh("sysctl", "-n", "vm.loadavg")))
    if phase == "pre":
        probe("cpu_idle_percent", lambda: parse_top_idle(
            sh("top", "-l", "2", "-n", "0", "-s", sample)))
    return snap


def evaluate(snap, policy, phase, self_pid=None):
    """Turn a snapshot into checks. Pure: no machine access."""
    checks = []
    self_pid = os.getpid() if self_pid is None else self_pid

    def add(check_id, inputs, passed, observed, required, fix):
        if phase == "post" and check_id in CALM_ONLY:
            return
        missing = [key for key in inputs if snap.get(key) is None]
        if missing:
            status = "error"
            observed = "probe failed: " + ", ".join(missing)
        else:
            status = "pass" if passed() else "fail"
            observed = observed()
        checks.append({"id": check_id, "status": status, "observed": observed,
                       "required": required, "fix": fix})

    energy, display, calm = policy["energy"], policy["display"], policy["calm"]
    pmset = snap.get("pmset") or {}
    apps = snap.get("apps") or []
    processes = [p for p in (snap.get("processes") or []) if p["pid"] != self_pid]
    displays = snap.get("displays") or []

    add("hardware_model", ["hardware_model"],
        lambda: snap["hardware_model"] == policy["hardware_model"],
        lambda: snap["hardware_model"], policy["hardware_model"],
        "Run this check on the reference machine.")
    add("ac_power", ["power_source"],
        lambda: snap["power_source"] == "AC Power",
        lambda: snap["power_source"], "AC Power", "Connect the power adapter.")
    add("battery_level", ["battery_percent"],
        lambda: snap["battery_percent"] >= energy["battery_min_percent"],
        lambda: "%d%%" % snap["battery_percent"],
        ">= %d%%" % energy["battery_min_percent"],
        "Charge first, so charging load does not overlap the run.")
    add("energy_mode", ["pmset"],
        lambda: pmset.get("powermode") == energy["powermode"],
        lambda: pmset.get("powermode"),
        "%d (%s)" % (energy["powermode"], energy["powermode_label"]),
        "System Settings > Battery > Energy Mode > Power Adapter: Automatic.")
    add("display_sleep", ["pmset"],
        lambda: pmset.get("displaysleep") == 0
        or pmset.get("displaysleep", 0) >= energy["display_sleep_min_minutes"],
        lambda: pmset.get("displaysleep"),
        "0 or >= %d minutes" % energy["display_sleep_min_minutes"],
        "Set 'Turn display off on power adapter' to Never.")
    add("system_sleep", ["pmset"],
        lambda: pmset.get("sleep") == energy["system_sleep_minutes"],
        lambda: pmset.get("sleep"), energy["system_sleep_minutes"],
        "Prevent automatic sleep on power adapter.")
    add("display_count", ["displays"],
        lambda: len(displays) == display["count"],
        lambda: len(displays), display["count"],
        "Disconnect every external display.")
    add("display_mode", ["displays"],
        lambda: any(d["builtin"] == display["builtin"]
                    and abs(d["refresh_hz"] - display["refresh_hz"]) < 0.5
                    and [d["width"], d["height"]] == display["points"]
                    for d in displays),
        lambda: ["%s %dx%d@%sHz" % ("built-in" if d["builtin"] else "external",
                                    d["width"], d["height"], d["refresh_hz"])
                 for d in displays],
        "built-in %dx%d@%dHz" % (display["points"][0], display["points"][1],
                                 display["refresh_hz"]),
        "System Settings > Displays: Refresh Rate 60 Hertz, default scaling.")
    add("auto_brightness", ["auto_brightness"],
        lambda: snap["auto_brightness"] == display["auto_brightness"],
        lambda: snap["auto_brightness"], display["auto_brightness"],
        "System Settings > Displays: turn off automatic brightness.")

    foreground = sorted({a["name"] for a in apps if a["type"] == "Foreground"
                         and a["bundle"] not in policy["foreground_bundle_allowlist"]})
    add("foreground_apps", ["apps"], lambda: not foreground, lambda: foreground,
        "only Finder and Terminal", "Quit every listed app.")

    allowed = policy["third_party_bundle_allowlist"]
    third_party = sorted({a["name"] for a in apps if a["bundle"]
                          and a["type"] != "Foreground"
                          and not a["bundle"].startswith("com.apple.")
                          and a["bundle"] not in allowed})
    add("third_party_agents", ["apps"], lambda: not third_party, lambda: third_party,
        "no third-party background apps", "Quit every listed menu-bar or helper app.")

    patterns = [re.compile(p, re.I) for p in policy["agent_process_patterns"]]
    agents = sorted({p["name"] for p in processes
                     if any(r.search(p["command"]) for r in patterns)})
    add("agent_processes", ["processes"], lambda: not agents, lambda: agents,
        "no agent, tmux, or caffeinate process",
        "Stop every agent and quit Focus Queue, then confirm tmux has exited.")

    add("backup_idle", ["backup_running"], lambda: not snap["backup_running"],
        lambda: snap["backup_running"], False, "Wait for Time Machine to finish.")
    add("thermal", ["thermal_limited"], lambda: not snap["thermal_limited"],
        lambda: snap["thermal_limited"], False, "Let the machine cool, then retry.")
    add("memory_free", ["memory_free_percent"],
        lambda: snap["memory_free_percent"] >= calm["memory_free_min_percent"],
        lambda: "%d%%" % snap["memory_free_percent"],
        ">= %d%%" % calm["memory_free_min_percent"], "Quit memory-heavy processes.")
    add("swap_used", ["swap_used_mb"],
        lambda: snap["swap_used_mb"] <= calm["swap_used_max_mb"],
        lambda: "%.0f MB" % snap["swap_used_mb"],
        "<= %d MB" % calm["swap_used_max_mb"], "Restart to clear swap, then retry.")
    add("cpu_idle", ["cpu_idle_percent"],
        lambda: snap["cpu_idle_percent"] >= calm["cpu_idle_min_percent"],
        lambda: "%.1f%%" % snap["cpu_idle_percent"],
        ">= %d%% over %ds" % (calm["cpu_idle_min_percent"], calm["cpu_sample_seconds"]),
        "Wait for background work to settle.")
    add("load_average", ["load1"], lambda: snap["load1"] <= calm["load1_max"],
        lambda: snap["load1"], "<= %.1f" % calm["load1_max"],
        "Wait for the 1-minute load to fall.")

    spotlight = sum(p["cpu"] for p in processes
                    if p["name"] in SPOTLIGHT)
    add("spotlight_idle", ["processes"],
        lambda: spotlight <= calm["spotlight_cpu_max_percent"],
        lambda: "%.1f%% of one core" % spotlight,
        "<= %d%% of one core" % calm["spotlight_cpu_max_percent"],
        "Wait for Spotlight indexing to finish.")

    hot = sorted({"%s %.0f%%" % (p["name"], p["cpu"])
                  for p in processes if p["cpu"] > calm["hot_process_max_percent"]})
    add("hot_processes", ["processes"], lambda: not hot, lambda: hot,
        "no process above %d%% of one core" % calm["hot_process_max_percent"],
        "Quit or wait out each listed process.")
    return checks


def verdict(checks):
    """Return (exit_code, label). A probe failure outranks a plain failure."""
    if any(c["status"] == "error" for c in checks):
        return EXIT_PROBE_FAILED, "REFUSED (probe failed)"
    if any(c["status"] == "fail" for c in checks):
        return EXIT_REFUSED, "REFUSED"
    return EXIT_QUIET, "QUIET"


def git_commit():
    try:
        return sh("git", "-C", HERE, "rev-parse", "HEAD").strip()
    except Exception:
        return None


def build_report(policy, phase, snap, checks):
    code, label = verdict(checks)
    return {
        "schema": "kairos.preflight.mac-quiet/1",
        "phase": phase,
        "verdict": label,
        "exit_code": code,
        "time_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "commit": git_commit(),
        "policy_version": policy["policy_version"],
        "platform": {"os_version": snap.get("os_version"), "os_build": snap.get("os_build")},
        "hardware": snap.get("hardware_model"),
        "power_mode": (snap.get("pmset") or {}).get("powermode"),
        "checks": checks,
        "failed": [c["id"] for c in checks if c["status"] != "pass"],
        "probe_errors": snap.get("probe_errors"),
    }


def render(report):
    lines = ["%s [%s] %s on %s, macOS %s (%s)" % (
        report["verdict"], report["phase"], len(report["failed"]) and
        "%d of %d checks failed" % (len(report["failed"]), len(report["checks"]))
        or "%d checks passed" % len(report["checks"]), report["hardware"],
        report["platform"]["os_version"], report["platform"]["os_build"])]
    for check in report["checks"]:
        if check["status"] != "pass":
            lines.append("  %-5s %s: %s (need %s)\n        %s" % (
                check["status"].upper(), check["id"], check["observed"],
                check["required"], check["fix"]))
    return "\n".join(lines)


def run_check(policy, phase, collector=collect):
    snap = collector(policy, phase)
    return build_report(policy, phase, snap, evaluate(snap, policy, phase))


def guarded_run(policy, command, collector=collect, runner=subprocess.call):
    """Return (exit_code, reports). The command runs only after a quiet check."""
    pre = run_check(policy, "pre", collector)
    if pre["exit_code"] != EXIT_QUIET:
        return pre["exit_code"], [pre]
    command_exit = runner(command)
    post = run_check(policy, "post", collector)
    if post["exit_code"] != EXIT_QUIET:
        return EXIT_RUN_INVALID, [pre, post]
    return command_exit, [pre, post]


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    command = []
    if "--" in argv:
        split = argv.index("--")
        argv, command = argv[:split], argv[split + 1:]
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--policy", default=DEFAULT_POLICY)
    parser.add_argument("--report", help="write the JSON report to this path")
    parser.add_argument("--phase", choices=["pre", "post"], default="pre")
    args = parser.parse_args(argv)
    with open(args.policy) as handle:
        policy = json.load(handle)
    if command:
        code, reports = guarded_run(policy, command)
    else:
        report = run_check(policy, args.phase)
        code, reports = report["exit_code"], [report]
    for report in reports:
        print(render(report))
    if command and len(reports) == 1:
        print("Measurement refused: the command did not run.")
    if code == EXIT_RUN_INVALID:
        print("Run invalid: discard this result and repeat it.")
    if args.report:
        with open(args.report, "w") as handle:
            json.dump(reports if command else reports[0], handle, indent=2)
            handle.write("\n")
    return code


if __name__ == "__main__":
    sys.exit(main())
