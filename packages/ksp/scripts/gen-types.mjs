#!/usr/bin/env node
// Regenerates packages/ksp/src/ksp/types.generated.ts from schema/ksp/v1
// (M4 section 10 "Types"). Build packages/ksp first: this reads dist/.
// `--check` exits 1 when the committed file is stale, without writing.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { ksp } = await import(new URL("../dist/index.js", import.meta.url).href);
const target = fileURLToPath(new URL("../src/ksp/types.generated.ts", import.meta.url));
const text = ksp.generateTypes(new ksp.KspRegistry());
if (process.argv.includes("--check")) {
  const current = readFileSync(target, "utf8");
  if (current !== text) {
    console.error("types.generated.ts is stale; run node packages/ksp/scripts/gen-types.mjs");
    process.exit(1);
  }
  console.log("types.generated.ts is current");
} else {
  writeFileSync(target, text);
  console.log(`wrote ${target}`);
}
