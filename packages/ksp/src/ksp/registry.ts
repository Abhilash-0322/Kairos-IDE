// The KSP v1 registry (./registry-core.ts) over the shipped schema directory,
// for Node callers.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SchemaSet } from "../schema-core.js";
import { KspRegistryCore, type MessagesFile } from "./registry-core.js";

export * from "./registry-core.js";

export const KSP_SCHEMA_DIR = fileURLToPath(new URL("../../schema/ksp/v1/", import.meta.url));

export class KspRegistry extends KspRegistryCore {
  declare readonly schemas: SchemaSet;

  constructor(dir: string = KSP_SCHEMA_DIR, options: { validate?: boolean } = {}) {
    const schemas = new SchemaSet(dir);
    const messages = JSON.parse(readFileSync(join(dir, "messages.json"), "utf8")) as MessagesFile;
    super({ messages, schemas: {} }, options, schemas);
  }
}

let shared: KspRegistry | undefined;
/** The registry over the shipped schemas, loaded once. */
export function kspRegistry(): KspRegistry {
  shared ??= new KspRegistry();
  return shared;
}
