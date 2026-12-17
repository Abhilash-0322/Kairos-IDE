// TEST ONLY. An interim, read-only RuntimeTokenSource over a JSON seed file
// (decision D1, the maintainer 2026-11-16, with KAI-021's conditions). Since outline
// 1.3, projects, tasks, and agents come from M5 storage; only runtime tokens
// stay here, because M5 has no token-hash columns until outline 1.7. kairosd
// reads it only when started with `--test-identity-seed <path>`. The seed lives
// under services/kairosd/test/fixtures, and its hashes are SHA-256s of fixture
// strings, never real tokens. TODO(outline 1.7): read runtime tokens from M5;
// delete this file and the flag then.
import { readFileSync, statSync } from "node:fs";
import type { RuntimeBinding } from "./handlers.js";
import type { RuntimeTokenSource } from "./identity.js";

type Seed = {
  version: 2;
  runtime_tokens?: (RuntimeBinding & { sha256: string; revoked?: boolean })[];
};

/**
 * Re-reads the seed when its mtime or size changes, so a test can revoke a
 * runtime token by rewriting the file (M4 section 5.2 "Revocation").
 */
export function seedRuntimeTokens(path: string): RuntimeTokenSource {
  let stamp = "";
  let seed: Seed = { version: 2 };
  const current = (): Seed => {
    const stat = statSync(path);
    const now = `${stat.mtimeMs}:${stat.size}`;
    if (now !== stamp) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Seed;
      if (parsed.version !== 2) throw new Error(`runtime-token seed ${path} has version ${String(parsed.version)}, expected 2`);
      seed = parsed;
      stamp = now;
    }
    return seed;
  };
  current(); // A bad seed fails startup, not the first hello.
  return {
    runtimeToken: (sha256) => {
      const row = current().runtime_tokens?.find((r) => r.sha256 === sha256 && r.revoked !== true);
      return row ? { kind: row.kind, task_id: row.task_id, agent_id: row.agent_id, session_id: row.session_id, runtime_epoch: row.runtime_epoch } : null;
    },
  };
}
