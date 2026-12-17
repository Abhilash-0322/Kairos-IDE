// node-pty 1.1.0 publishes prebuilds/darwin-*/spawn-helper without its exec bit,
// so every spawn fails with "posix_spawnp failed". Remove this once a pinned
// node-pty ships the helper as executable. Packaging must preserve this mode too.
import { chmodSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

if (process.platform === "darwin") {
  const require = createRequire(new URL("../services/kairos-pty/package.json", import.meta.url));
  const root = dirname(dirname(require.resolve("node-pty")));
  const helper = join(root, "prebuilds", `darwin-${process.arch}`, "spawn-helper");
  if (!existsSync(helper)) {
    console.error(`node-pty spawn-helper is missing: ${helper}`);
    process.exit(1);
  }
  chmodSync(helper, 0o755);
}
