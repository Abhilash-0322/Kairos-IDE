// Builds the workspace packages the desktop renderer imports, so Vite can
// resolve their dist/ exports. Their list is apps/desktop/tsconfig.json's
// "references", so adding a reference there is enough. Without this step a
// fresh checkout's `tauri dev` loads a blank, hidden window (KAI-085 F1:
// Vite "Failed to resolve import @kairos/domain/format-status").
// tauri.conf.json runs it first in beforeDevCommand and beforeBuildCommand. `tsc -b` is incremental, so a warm run is fast.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const tsconfig = JSON.parse(readFileSync(join(desktop, "tsconfig.json"), "utf8"));
const projects = (tsconfig.references ?? []).map((ref) => ref.path);
if (projects.length === 0) {
  console.error("build-deps: apps/desktop/tsconfig.json has no references");
  process.exit(1);
}
// The workspace root's typescript, run with this node, so no pnpm or PATH lookup.
// typescript exports only its library, so find bin/tsc next to it.
const lib = createRequire(join(desktop, "package.json")).resolve("typescript");
const tsc = join(dirname(lib), "..", "bin", "tsc");
const result = spawnSync(process.execPath, [tsc, "-b", ...projects], { cwd: desktop, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
