#!/usr/bin/env node
// KSP v1 freeze check (outline 2.3, KAI-059; freeze option A approved by the maintainer 2026-12-02).
// Compares schema/ksp/v1 with the frozen copy in schema/ksp/frozen/v1.0 and refuses every change
// the M4 section 5.3 freeze rules do not allow in a v1 minor:
//   - a frozen row (not marked provisional) keeps type, variant, kind, class, capability, core,
//     direction, since_minor, and its request/response/event refs; roles and hook tokens may only
//     grow; it never becomes provisional;
//   - a schema a frozen row reaches only changes additively. Requests (data clients send) may gain
//     optional fields, enum values and anyOf/oneOf branches, and may loosen bounds. Responses and
//     events (data clients read) may gain fields, enum values (every response enum is open) and
//     branches. Nothing is removed, renamed, retyped, or newly required in a request;
//   - every addition says when it shipped: a new row has since_minor 1..protocol.minor; a new
//     property, or a node that gained enum values, carries "$comment": "since 1.N";
//   - every new row, removed or changed provisional row, is named in the CHANGELOG after the freeze line.
// Before the freeze (no frozen copy) the check passes and says so.
// Usage: node scripts/freeze.mjs [--check] | --freeze --from <commit>
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA_ROOT = fileURLToPath(new URL("../schema/ksp/", import.meta.url));
export const CURRENT_DIR = join(SCHEMA_ROOT, "v1");
export const FROZEN_DIR = join(SCHEMA_ROOT, "frozen", "v1.0");
export const FREEZE_LINE = "v1.0 frozen";

/** Reads one registry directory: messages.json plus every *.schema.json. */
export function loadRegistry(dir) {
  const schemas = {};
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".schema.json")).sort()) schemas[name] = JSON.parse(readFileSync(join(dir, name), "utf8"));
  const changelogPath = join(dir, "CHANGELOG.md");
  return { messages: JSON.parse(readFileSync(join(dir, "messages.json"), "utf8")), schemas, changelog: existsSync(changelogPath) ? readFileSync(changelogPath, "utf8") : "" };
}

const rowKey = (row) => (row.variant === null || row.variant === undefined ? row.type : `${row.type}[${row.variant.field}=${JSON.stringify(row.variant.value)}]`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const IGNORED = new Set(["$comment", "description", "title", "examples", "$schema", "$id"]);
const UPPER = new Set(["maxLength", "maximum", "exclusiveMaximum", "maxItems", "maxProperties"]);
const LOWER = new Set(["minLength", "minimum", "exclusiveMinimum", "minItems", "minProperties"]);
const SINCE = /since 1\.(\d+)/;

/** Splits "file#/$defs/x" (or a local "#/$defs/x" read in `file`) into a resolvable key. */
function resolve(registry, file, ref) {
  const [target, pointer = ""] = ref.split("#");
  const name = target === "" ? file : target;
  let node = registry.schemas[name];
  for (const part of pointer.split("/").filter(Boolean)) node = node?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  return { file: name, node, key: `${name}#${pointer}` };
}

/** Every change from `frozen` to `current` that a v1 minor may not make. Empty means allowed. */
export function freezeProblems(frozen, current) {
  const out = [];
  const minor = current.messages.protocol?.minor ?? 0;
  if (current.messages.protocol?.major !== 1) out.push(`protocol.major is ${current.messages.protocol?.major}; a v1 minor keeps major 1`);
  if (minor < (frozen.messages.protocol?.minor ?? 0)) out.push(`protocol.minor went down from ${frozen.messages.protocol.minor} to ${minor}`);
  for (const [field, label] of [["capabilities", "capability"], ["roles", "role"]]) {
    for (const value of frozen.messages[field] ?? []) if (!(current.messages[field] ?? []).includes(value)) out.push(`${label} ${value} was removed`);
  }
  const sinceOk = (n) => Number.isSafeInteger(n) && n >= 1 && n <= minor;
  const freezeAt = current.changelog.indexOf(FREEZE_LINE);
  const changelogAfter = freezeAt < 0 ? "" : current.changelog.slice(freezeAt + FREEZE_LINE.length);
  const logged = (type, why) => {
    if (!changelogAfter.includes(`\`${type}\``)) out.push(`${type}: ${why}; name it (in backticks) in CHANGELOG.md after the "${FREEZE_LINE}" line`);
  };

  const frozenRows = new Map(frozen.messages.messages.map((row) => [rowKey(row), row]));
  const currentRows = new Map(current.messages.messages.map((row) => [rowKey(row), row]));
  for (const [key, row] of currentRows) {
    if (!Number.isSafeInteger(row.since_minor) || row.since_minor > minor) out.push(`${key}: since_minor ${row.since_minor} is past protocol.minor ${minor}`);
    if (frozenRows.has(key)) continue;
    if (!sinceOk(row.since_minor)) out.push(`${key}: a row added after the freeze needs since_minor 1..${minor}, not ${row.since_minor}`);
    logged(row.type, "a new row");
  }
  const roots = [];
  for (const [key, row] of frozenRows) {
    const now = currentRows.get(key);
    if (typeof row.provisional === "string") {
      if (now === undefined) logged(row.type, "a provisional row was removed");
      else if (!same({ ...row, provisional: undefined, phase: undefined }, { ...now, provisional: undefined, phase: undefined }) || !same(schemasOf(frozen, row), schemasOf(current, now))) logged(row.type, "a provisional row changed");
      continue;
    }
    if (now === undefined) {
      out.push(`${key}: a frozen row was removed (v2 only)`);
      continue;
    }
    if (typeof now.provisional === "string") out.push(`${key}: a frozen row cannot become provisional`);
    for (const field of ["type", "kind", "class", "capability", "core", "direction", "since_minor", "request", "response", "event"]) {
      if (!same(row[field], now[field])) out.push(`${key}: ${field} changed from ${JSON.stringify(row[field])} to ${JSON.stringify(now[field])} (v2 only)`);
    }
    for (const field of ["roles", "hook_tokens"]) {
      for (const value of row[field] ?? []) if (!(now[field] ?? []).includes(value)) out.push(`${key}: ${field} lost ${value} (v2 only)`);
    }
    if (row.remote_access !== now.remote_access && row.remote_access !== null) out.push(`${key}: remote_access changed from ${row.remote_access} to ${now.remote_access} (v2 only)`);
    if (row.request) roots.push([row.request, "in", key]);
    for (const field of ["response", "event"]) if (row[field]) roots.push([row[field], "out", key]);
  }

  const seen = new Set();
  const visit = (fNode, cNode, fFile, cFile, dir, path) => {
    if (typeof fNode !== "object" || fNode === null || Array.isArray(fNode)) {
      if (!same(fNode, cNode)) out.push(`${path}: changed from ${JSON.stringify(fNode)} to ${JSON.stringify(cNode)}`);
      return;
    }
    if (typeof cNode !== "object" || cNode === null || Array.isArray(cNode)) {
      out.push(`${path}: the schema was removed or replaced`);
      return;
    }
    if (typeof fNode.$ref === "string") {
      if (fNode.$ref !== cNode.$ref) {
        out.push(`${path}: $ref changed from ${fNode.$ref} to ${String(cNode.$ref)}`);
        return;
      }
      const f = resolve(frozen, fFile, fNode.$ref);
      const c = resolve(current, cFile, cNode.$ref);
      const mark = `${f.key}|${dir}`;
      if (!seen.has(mark)) {
        seen.add(mark);
        visit(f.node, c.node, f.file, c.file, dir, f.key);
      }
    }
    const requiredBefore = new Set(fNode.required ?? []);
    const requiredNow = new Set(cNode.required ?? []);
    for (const name of requiredNow) if (!requiredBefore.has(name) && dir !== "out") out.push(`${path}: request field ${name} became required (v2 only)`);
    for (const name of requiredBefore) if (!requiredNow.has(name) && dir !== "in") out.push(`${path}: response field ${name} is no longer required (v2 only)`);
    const propsBefore = fNode.properties ?? {};
    const propsNow = cNode.properties ?? {};
    for (const [name, schema] of Object.entries(propsBefore)) {
      if (!(name in propsNow)) out.push(`${path}: field ${name} was removed (v2 only)`);
      else visit(schema, propsNow[name], fFile, cFile, dir, `${path}/properties/${name}`);
    }
    for (const [name, schema] of Object.entries(propsNow)) {
      if (name in propsBefore) continue;
      const since = SINCE.exec(typeof schema?.$comment === "string" ? schema.$comment : "");
      if (since === null || !sinceOk(Number(since[1]))) out.push(`${path}: new field ${name} needs "$comment": "since 1.N" with N in 1..${minor}`);
    }
    if (Array.isArray(fNode.enum)) {
      const now = Array.isArray(cNode.enum) ? cNode.enum : [];
      for (const value of fNode.enum) if (!now.some((v) => same(v, value))) out.push(`${path}: enum value ${JSON.stringify(value)} was removed (v2 only)`);
      if (now.some((v) => !fNode.enum.some((w) => same(v, w)))) {
        const since = SINCE.exec(typeof cNode.$comment === "string" ? cNode.$comment : "");
        if (since === null || !sinceOk(Number(since[1]))) out.push(`${path}: new enum values need "$comment": "since 1.N" on this node`);
      }
    }
    for (const branch of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
      if (fNode[branch] === undefined && cNode[branch] === undefined) continue;
      const before = fNode[branch] ?? [];
      const now = Array.isArray(cNode[branch]) ? cNode[branch] : [];
      if (now.length < before.length || (branch !== "anyOf" && branch !== "oneOf" && now.length !== before.length)) out.push(`${path}: ${branch} went from ${before.length} to ${now.length} entries`);
      before.forEach((entry, i) => visit(entry, now[i], fFile, cFile, dir, `${path}/${branch}/${i}`));
    }
    const keys = new Set([...Object.keys(fNode), ...Object.keys(cNode)]);
    for (const key of keys) {
      if (IGNORED.has(key) || ["$ref", "required", "properties", "enum", "anyOf", "oneOf", "allOf", "prefixItems"].includes(key)) continue;
      const before = fNode[key];
      const now = cNode[key];
      if (same(before, now)) continue;
      if (dir === "in" && UPPER.has(key) && (now === undefined || (typeof before === "number" && now >= before))) continue;
      if (dir === "in" && LOWER.has(key) && (now === undefined || (typeof before === "number" && now <= before))) continue;
      if (dir === "in" && key === "type" && Array.isArray(now) && [before].flat().every((t) => now.includes(t))) continue;
      if (dir === "out" && before === undefined) continue; // a new bound on what kairosd sends never breaks a reader
      if (before !== undefined && now !== undefined && typeof before === "object" && typeof now === "object" && !Array.isArray(before)) {
        if (key === "$defs" || key === "definitions") continue; // reached through $ref, never directly
        visit(before, now, fFile, cFile, dir, `${path}/${key}`);
        continue;
      }
      out.push(`${path}: ${key} changed from ${JSON.stringify(before)} to ${JSON.stringify(now)}`);
    }
  };
  for (const [ref, dir, key] of roots) {
    const f = resolve(frozen, "", ref);
    const c = resolve(current, "", ref);
    const mark = `${f.key}|${dir}`;
    if (seen.has(mark)) continue;
    seen.add(mark);
    if (c.node === undefined) out.push(`${key}: schema ${ref} no longer resolves`);
    else visit(f.node, c.node, f.file, c.file, dir, `${ref} (${key})`);
  }
  return [...new Set(out)];
}

/** The resolved request/response/event schemas of a row, for the provisional-change test. */
function schemasOf(registry, row) {
  return ["request", "response", "event"].map((field) => (row[field] ? resolve(registry, "", row[field]).node : null));
}

/** Copies schema/ksp/v1 (registry, schemas, changelog) to the frozen copy. Fixtures stay in v1. */
export function freeze({ from, date = new Date().toISOString().slice(0, 10), current = CURRENT_DIR, target = FROZEN_DIR } = {}) {
  if (existsSync(target)) throw new Error(`${target} already exists; v1.0 is frozen once`);
  if (!/^[0-9a-f]{40}$/.test(from ?? "")) throw new Error("--from needs the full commit the frozen copy is taken from");
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(current).filter((file) => file.endsWith(".schema.json") || file === "messages.json")) cpSync(join(current, name), join(target, name));
  writeFileSync(join(target, "FROZEN.json"), `${JSON.stringify({ version: "1.0", from, date, rules: "docs/modules/m4-ksp.md section 5.3" }, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "--freeze") {
    freeze({ from: args[args.indexOf("--from") + 1] });
    console.log(`ksp freeze: copied ${CURRENT_DIR} to ${FROZEN_DIR}`);
  } else if (!existsSync(FROZEN_DIR)) {
    console.log("ksp freeze: v1 is not frozen yet; nothing to check");
  } else {
    const problems = freezeProblems(loadRegistry(FROZEN_DIR), loadRegistry(CURRENT_DIR));
    for (const problem of problems) console.error(`ksp freeze: ${problem}`);
    console.log(problems.length === 0 ? "ksp freeze: every change since v1.0 is allowed in a v1 minor" : `ksp freeze: ${problems.length} change(s) need a v2`);
    process.exitCode = problems.length === 0 ? 0 : 1;
  }
}
