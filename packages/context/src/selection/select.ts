// Launch selection (M6 section 6, D4: mechanism only). Pure: no clock, no
// randomness, no I/O. Identical inputs give byte-identical output on every OS.
// The cap H is an ordinary config value; changing it never changes the
// algorithm. Moved from benchmarks/tokens/select.mjs under outline 1.5b
// (KAI-051); the benchmark re-exports this implementation.

import { characters, estimateTokens } from "../placement/rules.js";
import type { Scope } from "../placement/types.js";
import type { LaunchContext, LaunchInput, ScopeFile } from "./types.js";

const HEADER = "## Kairos context\n";
const ORDER_EMIT: readonly Scope[] = ["user", "project", "task"];
const ORDER_FILL: readonly Scope[] = ["task", "project", "user"];
const FACT = /^- .+/;

export function heading(file: ScopeFile): string {
  if (file.scope === "user") return "\n### User\n";
  if (file.scope === "project") return `\n### Project ${file.target_id}\n`;
  return `\n### Task ${file.target_id}\n`;
}

export function disclosure(count: number, path: string): string {
  return `\n(${count} more facts not shown. Read ${path} for the rest.)\n`;
}

/** Largest character count whose chars/4 estimate is at or under `cap`. */
export function charLimit(cap: number): number {
  return 4 * cap + 1;
}

type FactLine = { line: string; index: number };

/** Lines matching `^- .+` are facts; other lines are authored notes, never injected. */
function eligible(file: ScopeFile): FactLine[] {
  return file.lines.map((line, index) => ({ line, index })).filter(({ line }) => FACT.test(line));
}

/** A line's cost is its character count plus 1 for its newline. */
const cost = (line: string): number => characters(line) + 1;

/**
 * M6 section 6's algorithm: fit everything when it fits; otherwise reserve the
 * disclosure line, give task and project floors of 0.375 each, fill newest
 * first within floors, then spend the remainder newest first across scopes.
 * Emit in user, project, task order, each scope in file order.
 */
export function selectLaunchContext(input: LaunchInput): LaunchContext {
  const files: Record<Scope, ScopeFile> = { user: input.user, project: input.project, task: input.task };
  const facts: Record<Scope, FactLine[]> = { user: eligible(files.user), project: eligible(files.project), task: eligible(files.task) };
  const cap = input.h_tokens;
  const limit = charLimit(cap);
  const present = ORDER_EMIT.filter((s) => facts[s].length > 0);
  const frame = characters(HEADER) + present.reduce((n, s) => n + characters(heading(files[s])), 0);
  const all = present.reduce((n, s) => n + facts[s].reduce((m, f) => m + cost(f.line), 0), 0);
  const chosen: Record<Scope, Set<number>> = { user: new Set(), project: new Set(), task: new Set() };

  if (present.length > 0 && frame + all <= limit) {
    for (const s of present) facts[s].forEach((f) => chosen[s].add(f.index));
  } else if (present.length > 0) {
    const longestPath = Math.max(...ORDER_EMIT.map((s) => characters(files[s].path)));
    const D = characters(disclosure(999, "x".repeat(longestPath)));
    const F = limit - frame - D;
    if (F > 0) {
      const floorTask = Math.floor(0.375 * F);
      const floorProject = Math.floor(0.375 * F);
      const floors: Record<Scope, number> = { task: floorTask, project: floorProject, user: F - floorTask - floorProject };
      const used: Record<Scope, number> = { user: 0, project: 0, task: 0 };
      let total = 0;
      for (const s of ORDER_FILL) {
        for (const f of [...facts[s]].reverse()) {
          if (used[s] + cost(f.line) > floors[s]) break;
          chosen[s].add(f.index);
          used[s] += cost(f.line);
          total += cost(f.line);
        }
      }
      for (const s of ORDER_FILL) {
        for (const f of [...facts[s]].reverse()) {
          if (chosen[s].has(f.index)) continue;
          if (total + cost(f.line) > F) continue;
          chosen[s].add(f.index);
          total += cost(f.line);
        }
      }
    }
  }

  const selected: LaunchContext["selected"] = [];
  const excluded: LaunchContext["excluded"] = [];
  let body = "";
  for (const s of ORDER_EMIT) {
    const keep = facts[s].filter((f) => chosen[s].has(f.index));
    const drop = facts[s].filter((f) => !chosen[s].has(f.index));
    if (keep.length > 0) {
      body += heading(files[s]) + keep.map((f) => `${f.line}\n`).join("");
      selected.push({ scope: s, count: keep.length, characters: keep.reduce((n, f) => n + cost(f.line), 0) });
    }
    if (drop.length > 0) excluded.push({ scope: s, count: drop.length, characters: drop.reduce((n, f) => n + cost(f.line), 0) });
  }
  const excludedCount = excluded.reduce((n, e) => n + e.count, 0);
  if (excludedCount > 0 && body !== "") {
    // Most excluded facts; ties go to task, project, user.
    const worst = [...excluded].sort((a, b) => b.count - a.count || ORDER_FILL.indexOf(a.scope) - ORDER_FILL.indexOf(b.scope))[0];
    if (worst) body += disclosure(excludedCount, files[worst.scope].path);
  }
  const text = body === "" ? "" : HEADER + body;
  const chars = characters(text);
  return { text, characters: chars, estimated_tokens: estimateTokens(chars), cap_tokens: cap, x_tokens: input.x_tokens, selected, excluded };
}
