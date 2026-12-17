import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateResult } from "../result-schema/validate.mjs";

const results = fileURLToPath(new URL("../results", import.meta.url));

const files = readdirSync(results, { recursive: true }).filter((name) => name.endsWith(".json"));

test("every committed result is schema-valid", () => {
  for (const file of files) {
    const { valid, errors } = validateResult(JSON.parse(readFileSync(join(results, file), "utf8")));
    assert.ok(valid, `${file}: ${errors.join("; ")}`);
  }
});
