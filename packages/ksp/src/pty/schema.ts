// The pty/v1 schema registry. It is the shared closed-subset validator
// (../schema-core.ts, M4 section 10) loaded over schema/pty/v1, with the
// "path: reason" result the host link has always used.
import { fileURLToPath } from "node:url";
import { SchemaSet } from "../schema-core.js";

export const SCHEMA_DIR = fileURLToPath(new URL("../../schema/pty/v1/", import.meta.url));

export class SchemaRegistry extends SchemaSet {
  constructor(dir: string = SCHEMA_DIR) {
    super(dir);
  }

  /** Returns null when valid, else the first violation as "path: reason". */
  validate(ref: string, value: unknown): string | null {
    const violation = this.check(ref, value);
    return violation === null ? null : `${violation.path}: ${violation.reason}`;
  }
}
