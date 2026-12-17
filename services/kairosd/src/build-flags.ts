// Build-time flags for kairosd. Development and test builds ship this file as written. A release
// build runs scripts/release-flags.mjs on dist/, which rewrites `testHooks` to false, so release
// builds ignore test-only hooks the way outline 5.x gates the app's probe and drill hooks
// (KAIROS_PROBE_REPORT and others; KAI-012 review of KAI-008, 2026-11-11). Keep the line below
// exactly as it is: the release step matches it and refuses to run if it is missing.
export const BUILD_FLAGS: { readonly testHooks: boolean } = { testHooks: true };
