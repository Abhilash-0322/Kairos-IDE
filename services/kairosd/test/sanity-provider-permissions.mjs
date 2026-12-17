// Explicit, installed-provider sanity; no model calls. The automated suite uses fake probes.
import { providerPermissionsSanity } from "./provider-permissions-sanity.mjs";

const results = await Promise.allSettled(["claude", "codex", "kimi"].map((provider) => providerPermissionsSanity(provider, { live: true })));
let failed = false;
for (const [i, result] of results.entries()) {
  if (result.status === "fulfilled") console.log(JSON.stringify(result.value));
  else { failed = true; console.error(`${["claude", "codex", "kimi"][i]}: ${result.reason?.stack ?? result.reason}`); }
}
if (failed) process.exitCode = 1;
