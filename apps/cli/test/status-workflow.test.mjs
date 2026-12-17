import { test } from "node:test";

if (process.env.KAIROS_PTY_BIN === undefined) {
  test("status-workflow native Rust host workflow omitted", { skip: "KAIROS_PTY_BIN is not set" }, () => {});
} else {
  await import("./status-workflow.integration.mjs");
}
