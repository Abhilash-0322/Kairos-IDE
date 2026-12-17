// Private folders on Windows. `chmod` there only toggles the read-only flag, so the
// 0700 and 0600 modes used everywhere else protect nothing. Windows decides by access
// list, and a new file takes its folder's. So kairosd sets one list on the support
// folder: this user and the system account (what backups and the disk checker run as),
// inherited by everything inside, and nothing taken from the folder above. Tokens, the
// lock and the database are then private from the moment they are created.
//
// The default place, %LOCALAPPDATA%\Kairos, is private already. This matters for a
// support folder somewhere else, such as C:\kairos, which every account could read.
import { spawnSync } from "node:child_process";
import { win32 } from "node:path";

/** Well-known SID of the system account; names are translated on other-language Windows. */
export const SYSTEM_SID = "S-1-5-18";
const SID = /S-1-5-21(?:-\d+){4}|S-1-12-1(?:-\d+){4}/;

/** The user's SID in `whoami /user /fo csv /nh`: `"pc\name","S-1-5-21-…"`. Null when there is none. */
export function parseWhoami(text: string): string | null {
  return SID.exec(text)?.[0] ?? null;
}

/** icacls arguments: drop inherited entries, then grant full control to the user and the system account. */
export function privateAclArgs(folder: string, sid: string): string[] {
  return [folder, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`, `*${SYSTEM_SID}:(OI)(CI)F`, "/q"];
}

export type AclRunner = (file: string, args: string[]) => { code: number | null; output: string };

const run: AclRunner = (file, args) => {
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 15_000, windowsHide: true });
  return { code: result.error ? null : result.status, output: result.error ? result.error.message : `${result.stdout}${result.stderr}`.trim() };
};

/** Makes `folder` private to this user. Throws when Windows refuses, so nothing secret is written there. */
export function makeFolderPrivate(folder: string, runner: AclRunner = run, env: NodeJS.ProcessEnv = process.env): void {
  const system32 = win32.join(env["SystemRoot"] ?? "C:\\Windows", "System32");
  const who = runner(win32.join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"]);
  const sid = who.code === 0 ? parseWhoami(who.output) : null;
  if (sid === null) throw new Error(`the current user's SID is unknown (whoami: ${who.output.slice(0, 200)})`);
  const acl = runner(win32.join(system32, "icacls.exe"), privateAclArgs(folder, sid));
  if (acl.code !== 0) throw new Error(`icacls could not make ${folder} private: ${acl.output.slice(0, 200)}`);
}
