// Process-table probes for the suite (GATES.md section 5). Unix uses ps and
// lsof; Windows uses CIM through PowerShell (Phase P: P.2).
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout) => resolve(error && !stdout ? "" : stdout));
  });
}

/** Every process with its parent, group, state, and full command line. */
export async function table() {
  if (process.platform === "win32") {
    const out = await run("powershell.exe", [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine)\" }",
    ]);
    return out.split(/\r?\n/).filter(Boolean).map((line) => {
      const [pid, ppid, command = ""] = line.split("\t");
      return { pid: Number(pid), ppid: Number(ppid), pgid: 0, stat: "", tty: "", command };
    });
  }
  const out = await run("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,tty=,command="]);
  return out.split("\n").filter((line) => line.trim()).map((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    return match
      ? { pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), stat: match[4], tty: match[5], command: match[6] }
      : null;
  }).filter(Boolean);
}

/** Live processes whose command line carries `mark` (zombies excluded). */
export async function marked(mark) {
  return (await table()).filter((row) => row.command.includes(mark) && !row.stat.startsWith("Z") && row.pid !== process.pid && !row.command.includes(" ps "));
}

export async function killMarked(mark) {
  const rows = await marked(mark);
  for (const row of rows) {
    try {
      process.kill(row.pid, "SIGKILL");
    } catch {}
  }
  return rows.length;
}

export async function zombiesOf(parent) {
  return (await table()).filter((row) => row.ppid === parent && row.stat.startsWith("Z"));
}

export async function rssKiB(pid) {
  if (process.platform === "win32") {
    const out = await run("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`]);
    return Math.round(Number(out.trim()) / 1024);
  }
  const out = await run("ps", ["-o", "rss=", "-p", String(pid)]);
  return Number(out.trim());
}

/**
 * G4's memory footprint of a host, from process rows `{ pid, ppid, stat, tty, rssKiB, command }`.
 * It counts the host plus its session keepers. A keeper is a direct child of the host that leads a
 * session on a terminal (stat `s`, tty set) and carries no `--kairos-mark=`. Excluded:
 * - Commands under test carry the run mark.
 * - `kairos-term` and the fake model have no terminal (GATES G4: `kairos-term` excluded).
 * Pure, so it is unit-tested without a host.
 */
export function hostFootprint(rows, hostPid) {
  const members = [];
  for (const row of rows) {
    if (row.pid === hostPid) {
      members.push({ pid: row.pid, role: "host", rssKiB: row.rssKiB });
    } else if (row.ppid === hostPid && /s/.test(row.stat) && !row.stat.startsWith("Z") && row.tty !== "" && row.tty !== "??" && !row.command.includes("--kairos-mark=")) {
      members.push({ pid: row.pid, role: "keeper", rssKiB: row.rssKiB });
    }
  }
  const host = members.find((m) => m.role === "host");
  const keepers = members.filter((m) => m.role === "keeper");
  const keeperKiB = keepers.reduce((sum, m) => sum + m.rssKiB, 0);
  return { members, hostKiB: host?.rssKiB ?? null, keeperKiB, keeperCount: keepers.length, totalKiB: host ? host.rssKiB + keeperKiB : null };
}

/**
 * Process rows for a host and its direct children, with RSS. `pgrep -P` and one `ps -p` call,
 * not `ps -A`, which took 10 to 13 s per walk under load (KAI-019). Unix only; Phase P: P.2.
 */
export async function hostRows(hostPid) {
  const children = (await run("pgrep", ["-P", String(hostPid)])).split("\n").map((s) => s.trim()).filter(Boolean);
  const out = await run("ps", ["-ww", "-o", "pid=,ppid=,stat=,tty=,rss=,command=", "-p", [String(hostPid), ...children].join(",")]);
  return out.split("\n").filter((line) => line.trim()).map((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line);
    return match ? { pid: Number(match[1]), ppid: Number(match[2]), stat: match[3], tty: match[4], rssKiB: Number(match[5]), command: match[6] } : null;
  }).filter(Boolean);
}

export async function descriptorCount(pid) {
  if (process.platform === "win32") {
    const out = await run("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).HandleCount`]);
    return Number(out.trim());
  }
  if (existsSync(`/proc/${pid}/fd`)) {
    return readdirSync(`/proc/${pid}/fd`).length;
  }
  const out = await run("lsof", ["-n", "-P", "-p", String(pid)]);
  return Math.max(0, out.split("\n").filter(Boolean).length - 1);
}

export async function threadCount(pid) {
  if (process.platform === "win32") {
    const out = await run("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).Threads.Count`]);
    return Number(out.trim());
  }
  if (existsSync(`/proc/${pid}/task`)) {
    return readdirSync(`/proc/${pid}/task`).length;
  }
  const out = await run("ps", ["-M", "-p", String(pid)]);
  return Math.max(0, out.split("\n").filter(Boolean).length - 1);
}

export async function processInfo(pid) {
  return (await table()).find((row) => row.pid === pid) ?? null;
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
