// KAI-156 lane F: after `project.update --rekey` commits, each renamed task's folder follows its
// key: `<support>/tasks/<OLD>` moves to `tasks/<NEW>` and `tasks/<OLD>` becomes a relative
// symlink to `<NEW>`, so running agents, the ECC PR bot and any path baked into a prompt keep
// working. QChat's task conversation file is renamed the same way (no link: kairosd is its only
// reader). Idempotent: it runs on every answer, replays included, and a finished move is a no-op.
import { lstat, mkdir, readlink, rename, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";

export type FolderOutcome = "moved" | "already" | "linked" | "none" | "conflict" | "failed";
export interface FolderMove { from: string; to: string; outcome: FolderOutcome; detail?: string }

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

async function kind(path: string): Promise<"missing" | "dir" | "link" | "other"> {
  try {
    const info = await lstat(path);
    return info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

async function moveOne(tasks: string, from: string, to: string): Promise<FolderMove> {
  const src = join(tasks, from);
  const dst = join(tasks, to);
  try {
    const [s, d] = [await kind(src), await kind(dst)];
    if (s === "link") {
      const target = await readlink(src);
      if (target === to || target === dst) return { from, to, outcome: "already" };
      return { from, to, outcome: "conflict", detail: `tasks/${from} is a link to ${target}` };
    }
    if (s === "dir" && d === "missing") {
      await rename(src, dst);
      await symlink(to, src);
      return { from, to, outcome: "moved" };
    }
    if (s === "dir" && d === "link" && [from, src].includes(await readlink(dst))) {
      // Going back to a former key: tasks/<to> is the link an earlier rekey left to this folder.
      await unlink(dst);
      await rename(src, dst);
      await symlink(to, src);
      return { from, to, outcome: "moved" };
    }
    if (s === "missing" && d === "dir") {
      // Moved, but the link is gone (or was never made): put it back.
      await symlink(to, src);
      return { from, to, outcome: "linked" };
    }
    if (s === "missing" && d === "missing") return { from, to, outcome: "none" };
    if (s === "missing") return { from, to, outcome: "conflict", detail: `tasks/${to} is not a folder` };
    return { from, to, outcome: "conflict", detail: s === "dir" ? `both tasks/${from} and tasks/${to} exist; nothing moved` : `tasks/${from} is not a folder` };
  } catch (error) {
    return { from, to, outcome: "failed", detail: (error as Error).message };
  }
}

async function renameConversation(support: string, from: string, to: string): Promise<void> {
  const dir = join(support, "qchat", "conversations");
  const src = join(dir, `task-${from.toUpperCase()}.json`);
  const dst = join(dir, `task-${to.toUpperCase()}.json`);
  if (await kind(src) === "other" && await kind(dst) === "missing") await rename(src, dst).catch(() => undefined);
}

/** Moves each renamed task's folder and links the old name to it. Never throws. */
export async function moveRekeyedFolders(support: string, renames: readonly { from: string; to: string }[]): Promise<FolderMove[]> {
  const tasks = join(support, "tasks");
  const out: FolderMove[] = [];
  if (renames.length > 0) await mkdir(tasks, { recursive: true, mode: 0o700 }).catch(() => undefined);
  for (const { from, to } of renames) {
    if (!SAFE_KEY.test(from) || !SAFE_KEY.test(to) || from === to) { out.push({ from, to, outcome: "failed", detail: "not a task key" }); continue; }
    out.push(await moveOne(tasks, from, to));
    await renameConversation(support, from, to).catch(() => undefined);
  }
  return out;
}
