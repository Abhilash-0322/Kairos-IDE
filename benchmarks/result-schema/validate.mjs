#!/usr/bin/env node
// Validates result JSON against the schema version it declares.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

const addFormats = addFormatsModule.default ?? addFormatsModule;

export const CURRENT_SCHEMA_VERSION = 1;

export function loadSchema(version = CURRENT_SCHEMA_VERSION) {
  return JSON.parse(readFileSync(new URL(`./result.v${version}.schema.json`, import.meta.url), "utf8"));
}

export function compile(schema) {
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });
  addFormats(ajv);
  return ajv.compile(schema);
}

export function validateResult(result) {
  const version = result?.schemaVersion;
  if (!Number.isInteger(version)) {
    return { valid: false, errors: ["schemaVersion is missing or is not an integer"] };
  }
  let schema;
  try {
    schema = loadSchema(version);
  } catch {
    return { valid: false, errors: [`no schema exists for schemaVersion ${version}`] };
  }
  const check = compile(schema);
  if (check(result)) {
    return { valid: true, errors: [] };
  }
  return { valid: false, errors: check.errors.map((e) => `${e.instancePath || "/"} ${e.message}`) };
}

// Lists every declared field as a dotted path, for the version-bump guard.
export function fieldPaths(schema) {
  const paths = [];
  const walk = (node, prefix) => {
    for (const [name, child] of Object.entries(node.properties ?? {})) {
      const path = prefix ? `${prefix}.${name}` : name;
      paths.push(path);
      walk(child, path);
      if (child.items) {
        walk(child.items, `${path}[]`);
      }
    }
  };
  walk(schema, "");
  return paths.sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("usage: validate.mjs <result.json> [more.json ...]");
    process.exit(2);
  }
  let failed = false;
  for (const file of files) {
    const { valid, errors } = validateResult(JSON.parse(readFileSync(file, "utf8")));
    console.log(`${valid ? "valid" : "INVALID"} ${file}`);
    for (const error of errors) {
      console.log(`  ${error}`);
    }
    failed ||= !valid;
  }
  process.exit(failed ? 1 : 0);
}
