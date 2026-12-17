import { test } from "node:test";
import { providerPermissionsSanity } from "./provider-permissions-sanity.mjs";

for (const provider of ["claude", "codex", "kimi"]) {
  test(`${provider}: each saved permission default reaches the managed launch's spawn flags`, () => providerPermissionsSanity(provider));
}
