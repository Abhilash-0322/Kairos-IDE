// Ends a process and everything it started. On macOS and Linux the process leads its
// own group (spawn with `detached: true`), so one signal reaches all of them. Windows
// has no groups and no signals: taskkill walks the tree and ends it at once.
import { execFile, spawnSync } from "node:child_process";
import { basename, win32 } from "node:path";

const system32 = (name: string): string => win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", name);

/** Signals the group `pid` leads. Throws when the group is gone, as process.kill does (never on Windows). */
export function signalTree(pid: number, signal: NodeJS.Signals, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") {
    process.kill(-pid, signal);
    return;
  }
  execFile(system32("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { timeout: 15_000, windowsHide: true }, () => { /* already gone */ });
}

/** The program name in `tasklist /fo csv /nh` output for one process, lowercase; null when it lists none. */
export function parseTasklist(text: string): string | null {
  return /^"([^"]+)","\d+"/m.exec(text)?.[1]?.toLowerCase() ?? null;
}

/** Whether `pid` runs `executable`, so a reused pid is not mistaken for it. */
export function runsExecutable(pid: number, executable: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") {
    const list = spawnSync(system32("tasklist.exe"), ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    return list.status === 0 && parseTasklist(list.stdout) === win32.basename(executable).toLowerCase();
  }
  const ps = spawnSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 });
  if (ps.status !== 0) return false;
  return ps.stdout.includes(basename(executable));
}
