// The shared validator (./schema-validator.ts, M4 section 10) loaded from a
// schema directory, for Node callers.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SchemaValidator, type SchemaDocuments } from "./schema-validator.js";

export { SCHEMA_KEYWORDS, SchemaValidator, type Json, type SchemaDocuments, type Violation } from "./schema-validator.js";

/** Reads every `*.schema.json` file in a directory. */
export function readSchemaDocuments(dir: string): SchemaDocuments {
  const documents: Record<string, unknown> = {};
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".schema.json")).sort()) {
    documents[name] = JSON.parse(readFileSync(join(dir, name), "utf8"));
  }
  return documents;
}

export class SchemaSet extends SchemaValidator {
  readonly dir: string;

  constructor(dir: string) {
    super(readSchemaDocuments(dir));
    this.dir = dir;
  }
}
