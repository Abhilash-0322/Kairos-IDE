import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";

// Reuse installed external packages, but point workspace links into the snapshot.
// Linking an entire node_modules directory would test stale source-checkout dist.
export function linkDependencies(source, snapshot, workspaces) {
  const localPaths = new Map(workspaces.map((workspace) => [realpathSync(join(source, workspace.path)), workspace.path]));
  const mirror = (from, to) => {
    if (!existsSync(from)) return;
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      // pnpm 11.28's task-run-state dir is machine-local run state, not a
      // package; mirrored as a symlink it makes pnpm refuse the snapshot
      // (ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH).
      if (entry.name === ".pnpm-task-run-state-v1") continue;
      const input = join(from, entry.name);
      const output = join(to, entry.name);
      if (entry.name.startsWith("@") && entry.isDirectory()) {
        mirror(input, output);
      } else {
        const target = realpathSync(input);
        const workspacePath = localPaths.get(target);
        symlinkSync(workspacePath ? join(snapshot, workspacePath) : target, output, "junction");
      }
    }
  };
  mirror(join(source, "node_modules"), join(snapshot, "node_modules"));
  for (const workspace of workspaces) mirror(join(source, workspace.path, "node_modules"), join(snapshot, workspace.path, "node_modules"));
}

export function snapshotSource(source, snapshot, workspaces) {
  const git = (args) => execFileSync("git", args, { cwd: source, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["clone", "--quiet", "--shared", "--no-checkout", source, snapshot]);
  execFileSync("git", ["checkout", "--quiet", "--detach", "HEAD"], { cwd: snapshot });
  const paths = new Set([
    ...git(["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]).split("\0"),
    ...git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
  ].filter(Boolean));
  for (const path of paths) {
    const input = join(source, path);
    const output = join(snapshot, path);
    // All paths come from git, but retain this boundary before copying/removing.
    if (relative(source, input).startsWith("..")) throw new Error(`unsafe snapshot path ${path}`);
    rmSync(output, { force: true, recursive: true });
    let stat;
    try { stat = lstatSync(input); } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    mkdirSync(dirname(output), { recursive: true });
    if (stat.isDirectory()) throw new Error(`unsupported source directory ${path}`);
    cpSync(input, output, { dereference: false, verbatimSymlinks: true });
  }
  linkDependencies(source, snapshot, workspaces);
}
