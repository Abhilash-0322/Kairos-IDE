// Simulated launches for KAI-009 SC8 and M6-C9/C10: empty, typical, and
// saturated scopes. "Typical" replays the byte sizes observed in Focus Queue
// (fixtures/observed-sizes.json), capped at the scope budgets; "saturated"
// fills every scope to its budget (KAI-009 R7). Facts come from the corpus dev
// split, so line lengths are realistic. All token values are chars/4 estimates.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { selectLaunchContext } from "./select.mjs";

export const DEFAULT_X = 800;
export const SCENARIOS = ["empty", "typical", "saturated"];

export function loadObservedSizes() {
  return JSON.parse(readFileSync(new URL("fixtures/observed-sizes.json", import.meta.url), "utf8"));
}

/** Lines "- fact" taken from `pool` starting at `offset`, while the file stays within `bytes`. */
export function fillLines(pool, bytes, offset) {
  const lines = [];
  let used = 0;
  if (pool.length === 0) return lines;
  for (let i = 0; i < pool.length; i++) {
    const line = `- ${pool[(offset + i) % pool.length]}`;
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (used + size > bytes) break;
    lines.push(line);
    used += size;
  }
  return lines;
}

function scopeFile(scope, targetId, lines) {
  const path = scope === "user" ? "user/data.md" : scope === "project" ? `projects/${targetId}/data.md` : `tasks/${targetId}/data.md`;
  return { scope, target_id: targetId, path, lines };
}

/** Builds the launch inputs for one scenario. Deterministic for fixed pools and sizes. */
export function scenarioInputs(name, { pools, sizes, budgets, xTokens = DEFAULT_X, hTokens = xTokens - 1 }) {
  return sizes.tasks.map((t, i) => {
    const target = {
      empty: { user: 0, project: 0, task: 0 },
      typical: {
        user: Math.min(sizes.user, budgets.user),
        project: Math.min(sizes.projects[t.project_id] ?? 0, budgets.project),
        task: Math.min(t.bytes, budgets.task),
      },
      saturated: { ...budgets },
    }[name];
    if (!target) throw new Error(`unknown scenario ${name}`);
    return {
      x_tokens: xTokens,
      h_tokens: hTokens,
      user: scopeFile("user", "user", fillLines(pools.user, target.user, i * 7)),
      project: scopeFile("project", t.project_id, fillLines(pools.project, target.project, i * 11)),
      task: scopeFile("task", t.task_id, fillLines(pools.task, target.task, i * 13)),
    };
  });
}

export function runScenario(name, options) {
  const launches = scenarioInputs(name, options).map((input) => {
    const start = performance.now();
    const ctx = selectLaunchContext(input);
    const selectMs = performance.now() - start;
    const selected = ctx.selected.reduce((n, s) => n + s.count, 0);
    const excluded = ctx.excluded.reduce((n, s) => n + s.count, 0);
    return { estimated_tokens: ctx.estimated_tokens, characters: ctx.characters, selected, excluded, select_ms: Number(selectMs.toFixed(4)), text_sha: createHash("sha256").update(ctx.text).digest("hex") };
  });
  return { name, launches };
}

export function runAllScenarios(options) {
  return { xTokens: options.xTokens ?? DEFAULT_X, capTokens: options.hTokens ?? (options.xTokens ?? DEFAULT_X) - 1, scenarios: SCENARIOS.map((n) => runScenario(n, options)) };
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

/** Average, p50, p95, max (nearest-rank), and exclusion rate for a scenario. */
export function summarizeLaunches(launches) {
  const tokens = launches.map((l) => l.estimated_tokens).sort((a, b) => a - b);
  const sel = launches.reduce((n, l) => n + l.selected, 0);
  const exc = launches.reduce((n, l) => n + l.excluded, 0);
  return {
    launches: launches.length,
    avg: tokens.length ? tokens.reduce((a, b) => a + b, 0) / tokens.length : null,
    p50: percentile(tokens, 50),
    p95: percentile(tokens, 95),
    max: tokens.at(-1) ?? null,
    exclusionRate: sel + exc === 0 ? 0 : exc / (sel + exc),
  };
}
