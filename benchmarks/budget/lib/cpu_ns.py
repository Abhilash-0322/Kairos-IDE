#!/usr/bin/env python3
"""Prints cumulative user+system CPU nanoseconds for each pid, as JSON {pid: ns}.

macOS only: proc_pid_rusage(RUSAGE_INFO_V2) from libproc, read through ctypes,
so no package is needed. ri_user_time and ri_system_time are in Mach absolute
time units; mach_timebase_info converts them to nanoseconds (125/3 on Apple
silicon). `ps` reports CPU in 10 ms ticks, too coarse for an idle host.
A pid that is gone or not readable maps to null.
Usage: python3 -I cpu_ns.py <pid> [<pid> ...]
"""
import ctypes
import json
import sys

RUSAGE_INFO_V2 = 2


class RusageInfoV2(ctypes.Structure):
    _fields_ = [
        ("ri_uuid", ctypes.c_uint8 * 16),
        ("ri_user_time", ctypes.c_uint64),
        ("ri_system_time", ctypes.c_uint64),
        ("ri_pkg_idle_wkups", ctypes.c_uint64),
        ("ri_interrupt_wkups", ctypes.c_uint64),
        ("ri_pageins", ctypes.c_uint64),
        ("ri_wired_size", ctypes.c_uint64),
        ("ri_resident_size", ctypes.c_uint64),
        ("ri_phys_footprint", ctypes.c_uint64),
        ("ri_proc_start_abstime", ctypes.c_uint64),
        ("ri_proc_exit_abstime", ctypes.c_uint64),
        ("ri_child_user_time", ctypes.c_uint64),
        ("ri_child_system_time", ctypes.c_uint64),
        ("ri_child_pkg_idle_wkups", ctypes.c_uint64),
        ("ri_child_interrupt_wkups", ctypes.c_uint64),
        ("ri_child_pageins", ctypes.c_uint64),
        ("ri_child_elapsed_abstime", ctypes.c_uint64),
        ("ri_diskio_bytesread", ctypes.c_uint64),
        ("ri_diskio_byteswritten", ctypes.c_uint64),
    ]


class TimebaseInfo(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


def main(pids):
    libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
    timebase = TimebaseInfo()
    libc.mach_timebase_info(ctypes.byref(timebase))
    out = {}
    for pid in pids:
        info = RusageInfoV2()
        rc = libc.proc_pid_rusage(ctypes.c_int(pid), ctypes.c_int(RUSAGE_INFO_V2), ctypes.byref(info))
        if rc != 0:
            out[str(pid)] = None
            continue
        ticks = info.ri_user_time + info.ri_system_time
        out[str(pid)] = ticks * timebase.numer // timebase.denom
    print(json.dumps(out))


if __name__ == "__main__":
    main([int(arg) for arg in sys.argv[1:]])
