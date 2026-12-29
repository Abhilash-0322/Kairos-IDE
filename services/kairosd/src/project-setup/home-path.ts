// Expand only the current user's home shorthand. Do not interpret shell syntax.
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export function expandProjectHome(path: string, home = homedir(), platform: NodeJS.Platform = process.platform): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || (platform === "win32" && path.startsWith("~\\"))) {
    return (platform === "win32" ? win32 : posix).join(home, path.slice(2));
  }
  return path;
}
