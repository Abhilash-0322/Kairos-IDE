import { test } from "node:test";

if (process.env.KAIROS_PTY_BIN === undefined) {
  test("provider-lifecycle-workflow native Rust host workflow omitted", { skip: "KAIROS_PTY_BIN is not set" }, () => {});
} else {
  await import("./provider-lifecycle-workflow.integration.mjs");
}
