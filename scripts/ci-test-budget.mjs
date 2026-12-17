// One budget covers both levels. Three workspaces must not each spawn a full
// machine's worth of node:test file workers.
export function testBudget(value = process.env.KAIROS_TEST_CONCURRENCY, pooledCount = 1) {
  const configured = Number(value ?? 3);
  const total = Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 3;
  const workspaces = Math.min(total, Math.max(1, pooledCount));
  return { total, workspaces, filesPerWorkspace: Math.floor(total / workspaces) };
}
