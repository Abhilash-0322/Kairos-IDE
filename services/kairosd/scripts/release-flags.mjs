#!/usr/bin/env node
// Release step for kairosd's build-time flags (src/build-flags.ts): rewrites dist/build-flags.js
// so `testHooks` is false. A release build runs it after `tsc -b`; nothing else may set the flag.
// It refuses, and changes nothing, unless it finds the development line exactly once.
// Usage: node scripts/release-flags.mjs <kairosd dist directory>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DEVELOPMENT = "export const BUILD_FLAGS = { testHooks: true };";
const RELEASE = "export const BUILD_FLAGS = { testHooks: false };";

export function applyReleaseFlags(distDir) {
  const file = join(distDir, "build-flags.js");
  const text = readFileSync(file, "utf8");
  if (text.split(DEVELOPMENT).length !== 2) {
    throw new Error(`${file} does not hold the development flag line exactly once; refusing to guess`);
  }
  writeFileSync(file, text.replace(DEVELOPMENT, RELEASE));
  return file;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dist = process.argv[2];
  if (!dist) {
    console.error("usage: node scripts/release-flags.mjs <kairosd dist directory>");
    process.exit(64);
  }
  console.log(`release flags written to ${applyReleaseFlags(dist)}`);
}
