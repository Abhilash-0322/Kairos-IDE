// The one JSON Schema validator for both protocols (M4 section 10: "KSP and
// pty/v1 share one validator"). It implements a closed keyword subset and
// refuses to load a schema that uses any other keyword, so an unsupported rule
// can never pass silently. `$ref` resolves only within the loaded set. This
// file has no Node built-ins: it takes schema documents already parsed, so the
// webview client can validate too (M13 section 9.3); ./schema-core.ts loads a
// directory for Node callers.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type SchemaNode = boolean | { [key: string]: Json };

/** M4 section 10's normative list: 25 keywords. */
export const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "$schema", "$id", "$defs", "$ref", "$comment", "title", "description",
  "type", "properties", "required", "additionalProperties", "propertyNames", "items", "minItems", "maxItems",
  "enum", "const", "minimum", "maximum", "minLength", "maxLength", "pattern",
  "allOf", "anyOf", "oneOf",
]);

/**
 * The first failing value. `pointer` is its RFC 6901 JSON Pointer (M4 section
 * 4.4 `details.pointer`), `keyword` the schema keyword that failed, and
 * `path` the older `$.a[0]` form pty/v1 messages use.
 */
export type Violation = { pointer: string; keyword: string; path: string; reason: string };

const escapePointer = (part: string) => part.replaceAll("~", "~0").replaceAll("/", "~1");

/** Parsed schema files by file name. Only names ending in `.schema.json` load. */
export type SchemaDocuments = Readonly<Record<string, unknown>>;

export class SchemaValidator {
  private readonly files = new Map<string, SchemaNode>();
  private readonly patterns = new Map<string, RegExp>();

  constructor(documents: SchemaDocuments) {
    for (const name of Object.keys(documents).filter((file) => file.endsWith(".schema.json")).sort()) {
      const schema = documents[name] as SchemaNode;
      this.audit(schema as Json, name);
      this.files.set(name, schema);
    }
  }

  /** Every loaded schema file name. */
  fileNames(): string[] {
    return [...this.files.keys()];
  }

  private audit(node: Json, where: string): void {
    if (typeof node !== "object" || node === null || Array.isArray(node)) {
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (!SCHEMA_KEYWORDS.has(key)) {
        throw new Error(`${where}: unsupported schema keyword "${key}"`);
      }
      if (key === "properties" || key === "$defs") {
        for (const [name, child] of Object.entries(value as Record<string, Json>)) {
          this.audit(child, `${where}/${key}/${name}`);
        }
      } else if (key === "allOf" || key === "anyOf" || key === "oneOf") {
        (value as Json[]).forEach((child, index) => this.audit(child, `${where}/${key}/${index}`));
      } else if (key === "items" || key === "additionalProperties" || key === "propertyNames") {
        this.audit(value, `${where}/${key}`);
      }
    }
  }

  has(ref: string): boolean {
    try {
      this.resolve(ref, "");
      return true;
    } catch {
      return false;
    }
  }

  /** Every `$ref` in every loaded file that does not resolve, as "file: ref". */
  danglingRefs(): string[] {
    const out: string[] = [];
    const walk = (node: Json, file: string) => {
      if (typeof node !== "object" || node === null) return;
      if (Array.isArray(node)) {
        node.forEach((child) => walk(child, file));
        return;
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "$ref" && typeof value === "string") {
          try {
            this.resolve(value, file);
          } catch {
            out.push(`${file}: ${value}`);
          }
        } else if (key !== "const" && key !== "enum") {
          walk(value, file);
        }
      }
    };
    for (const [file, node] of this.files) walk(node as Json, file);
    return out;
  }

  private resolve(ref: string, currentFile: string): { node: SchemaNode; file: string } {
    const [filePart, pointer = ""] = ref.split("#");
    const file = filePart === "" || filePart === undefined ? currentFile : filePart;
    let node: Json | undefined = this.files.get(file) as Json | undefined;
    if (node === undefined) {
      throw new Error(`schema file ${file} is not loaded`);
    }
    for (const part of pointer.split("/").filter(Boolean)) {
      node = (node as Record<string, Json>)[decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~")];
      if (node === undefined) {
        throw new Error(`schema ref ${ref} does not resolve`);
      }
    }
    return { node: node as SchemaNode, file };
  }

  /** Top-level required property names of a schema, following `$ref` and `allOf`. */
  requiredNames(ref: string): Set<string> {
    // A node's own required names plus every allOf child's; an anyOf/oneOf contributes only the
    // names every alternative requires (outline 1.7: session.create's two bodies both do).
    const visit = (node: SchemaNode, file: string): Set<string> => {
      if (typeof node !== "object" || node === null) return new Set();
      const names = new Set<string>((node.required as string[] | undefined) ?? []);
      if (typeof node.$ref === "string") {
        const target = this.resolve(node.$ref, file);
        for (const name of visit(target.node, target.file)) names.add(name);
      }
      for (const sub of (node.allOf as SchemaNode[] | undefined) ?? []) for (const name of visit(sub, file)) names.add(name);
      for (const key of ["anyOf", "oneOf"] as const) {
        const subs = node[key] as SchemaNode[] | undefined;
        if (subs === undefined || subs.length === 0) continue;
        const sets = subs.map((sub) => visit(sub, file));
        for (const name of sets[0] ?? new Set<string>()) if (sets.every((s) => s.has(name))) names.add(name);
      }
      return names;
    };
    const { node, file } = this.resolve(ref, "");
    return visit(node, file);
  }

  /** The raw schema node a ref names, for generators. */
  node(ref: string, currentFile = ""): { node: Json; file: string } {
    const { node, file } = this.resolve(ref, currentFile);
    return { node: node as Json, file };
  }

  /** Every `$defs` name in one loaded file. */
  defNames(file: string): string[] {
    const schema = this.files.get(file);
    return typeof schema === "object" && schema !== null && typeof schema.$defs === "object" && schema.$defs !== null ? Object.keys(schema.$defs) : [];
  }

  /** Returns null when valid, else the first violation. */
  check(ref: string, value: unknown): Violation | null {
    const { node, file } = this.resolve(ref, "");
    return this.walk(node, value, "$", "", file);
  }

  private regex(pattern: string): RegExp {
    let compiled = this.patterns.get(pattern);
    if (compiled === undefined) {
      compiled = new RegExp(pattern, "u");
      this.patterns.set(pattern, compiled);
    }
    return compiled;
  }

  private walk(schema: SchemaNode, value: unknown, path: string, pointer: string, file: string): Violation | null {
    const fail = (keyword: string, reason: string, at: { path: string; pointer: string } = { path, pointer }): Violation => ({
      pointer: at.pointer,
      keyword,
      path: at.path,
      reason,
    });
    if (schema === true) {
      return null;
    }
    if (schema === false) {
      return fail("false", "not allowed");
    }
    if (typeof schema.$ref === "string") {
      const target = this.resolve(schema.$ref, file);
      const error = this.walk(target.node, value, path, pointer, target.file);
      if (error !== null) {
        return error;
      }
    }
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
      if (!types.some((type) => typeMatches(type, value))) {
        return fail("type", `expected ${types.join(" or ")}`);
      }
    }
    if (schema.const !== undefined && !deepEqual(schema.const, value)) {
      return fail("const", `expected ${JSON.stringify(schema.const)}`);
    }
    if (Array.isArray(schema.enum) && !schema.enum.some((option) => deepEqual(option, value))) {
      return fail("enum", `not one of ${JSON.stringify(schema.enum)}`);
    }
    if (typeof value === "number") {
      if (typeof schema.minimum === "number" && value < schema.minimum) {
        return fail("minimum", `below ${schema.minimum}`);
      }
      if (typeof schema.maximum === "number" && value > schema.maximum) {
        return fail("maximum", `above ${schema.maximum}`);
      }
    }
    if (typeof value === "string") {
      const length = [...value].length;
      if (typeof schema.minLength === "number" && length < schema.minLength) {
        return fail("minLength", `shorter than ${schema.minLength}`);
      }
      if (typeof schema.maxLength === "number" && length > schema.maxLength) {
        return fail("maxLength", `longer than ${schema.maxLength}`);
      }
      if (typeof schema.pattern === "string" && !this.regex(schema.pattern).test(value)) {
        return fail("pattern", `does not match ${schema.pattern}`);
      }
    }
    if (Array.isArray(value)) {
      if (typeof schema.minItems === "number" && value.length < schema.minItems) {
        return fail("minItems", `fewer than ${schema.minItems} items`);
      }
      if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
        return fail("maxItems", `more than ${schema.maxItems} items`);
      }
      if (schema.items !== undefined) {
        for (let index = 0; index < value.length; index += 1) {
          const error = this.walk(schema.items as SchemaNode, value[index], `${path}[${index}]`, `${pointer}/${index}`, file);
          if (error !== null) {
            return error;
          }
        }
      }
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      for (const name of (schema.required as string[] | undefined) ?? []) {
        if (!Object.hasOwn(record, name)) {
          return fail("required", "required", { path: `${path}.${name}`, pointer: `${pointer}/${escapePointer(name)}` });
        }
      }
      const properties = (schema.properties ?? {}) as Record<string, SchemaNode>;
      for (const [name, child] of Object.entries(record)) {
        const childPath = `${path}.${name}`;
        const childPointer = `${pointer}/${escapePointer(name)}`;
        const sub = Object.hasOwn(properties, name) ? properties[name] : undefined;
        if (sub !== undefined) {
          const error = this.walk(sub, child, childPath, childPointer, file);
          if (error !== null) {
            return error;
          }
        } else if (schema.additionalProperties !== undefined) {
          const error = this.walk(schema.additionalProperties as SchemaNode, child, childPath, childPointer, file);
          if (error !== null) {
            return error.keyword === "false" ? { ...error, keyword: "additionalProperties" } : error;
          }
        }
        if (schema.propertyNames !== undefined) {
          const error = this.walk(schema.propertyNames as SchemaNode, name, `${path}{${name}}`, childPointer, file);
          if (error !== null) {
            return { ...error, keyword: "propertyNames" };
          }
        }
      }
    }
    for (const sub of (schema.allOf as SchemaNode[] | undefined) ?? []) {
      const error = this.walk(sub, value, path, pointer, file);
      if (error !== null) {
        return error;
      }
    }
    if (Array.isArray(schema.anyOf)) {
      const errors = (schema.anyOf as SchemaNode[]).map((sub) => this.walk(sub, value, path, pointer, file));
      if (!errors.includes(null)) {
        return errors[0] ?? fail("anyOf", "matches no alternative");
      }
    }
    if (Array.isArray(schema.oneOf)) {
      const matches = (schema.oneOf as SchemaNode[]).filter((sub) => this.walk(sub, value, path, pointer, file) === null).length;
      if (matches !== 1) {
        return fail("oneOf", `matches ${matches} alternatives, expected exactly 1`);
      }
    }
    return null;
  }
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return false;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
