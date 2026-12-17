// A small argv parser: long flags only, declared up front, so a mistyped flag
// is a usage error instead of a silently ignored option. `--` ends the flags;
// everything after it is kept verbatim (the argv of a session to create).

export class UsageError extends Error {}

export type FlagSpec = { boolean?: readonly string[]; value?: readonly string[]; repeat?: readonly string[] };

export type Parsed = {
  positionals: string[];
  /** Everything after `--`, verbatim. */
  rest: string[];
  has(flag: string): boolean;
  value(flag: string): string | undefined;
  values(flag: string): string[];
};

export function parseArgs(argv: readonly string[], spec: FlagSpec): Parsed {
  const booleans = new Set(spec.boolean ?? []);
  const single = new Set(spec.value ?? []);
  const repeated = new Set(spec.repeat ?? []);
  const seen = new Map<string, string[]>();
  const positionals: string[] = [];
  let rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      rest = argv.slice(i + 1);
      break;
    }
    if (!arg.startsWith("--") || arg === "--") {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (booleans.has(name)) {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      seen.set(name, ["true"]);
      continue;
    }
    if (!single.has(name) && !repeated.has(name)) throw new UsageError(`unknown flag --${name}`);
    const value = inline ?? argv[(i += 1)];
    if (value === undefined) throw new UsageError(`--${name} needs a value`);
    if (single.has(name) && seen.has(name)) throw new UsageError(`--${name} given twice`);
    seen.set(name, [...(seen.get(name) ?? []), value]);
  }
  return {
    positionals,
    rest,
    has: (flag) => seen.has(flag),
    value: (flag) => seen.get(flag)?.[0],
    values: (flag) => seen.get(flag) ?? [],
  };
}

/** A positive integer flag within [min, max], or the fallback when absent. */
export function intFlag(parsed: Parsed, flag: string, fallback: number, min: number, max: number): number {
  const raw = parsed.value(flag);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`--${flag} must be an integer from ${min} to ${max}, got "${raw}"`);
  return n;
}
