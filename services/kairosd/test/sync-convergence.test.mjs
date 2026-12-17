// KAI-193 L1, M21-C1: convergence property test. Three in-process hosts (real storage core, real
// capture triggers, real SyncEngineImpl) make random shared edits through random partitions and
// reconnects, with fake clocks up to 2 minutes apart and crashes injected inside apply
// transactions. After every link is restored and the hosts catch up, the canonical dumps of the
// shared tables must be identical and every task key unique. A failing seed is printed.
//
// KAIROS_SYNC_SEEDS=<n> overrides the 1,000 runs; KAIROS_SYNC_SEED=<s> runs one seed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TestHost, linkPair, rng, syncStore } from "./sync-helpers.mjs";

const RUNS = Number(process.env.KAIROS_SYNC_SEEDS ?? 1000);
const ONE = process.env.KAIROS_SYNC_SEED;
const MAX_SKEW_MS = 120_000;
const STATUSES = ["todo", "in_progress", "blocked", "review", "resolved", "cancelled", "backlog"];
const PRIORITIES = ["critical", "high", "medium", "low"];
const stats = { crashes: 0, refused: 0, edits: 0, creates: 0, partitions: 0, renamed: 0 };

async function quiesce(hosts) {
  for (let round = 0; round < 8; round += 1) {
    for (const h of hosts) await h.engine.syncNow();
    const vectors = hosts.map((h) => JSON.stringify(Object.entries(h.db.prepare("SELECT origin_host_id, max(origin_seq) AS s FROM sync_changes GROUP BY origin_host_id").all().map((r) => [r.origin_host_id, r.s])).sort()));
    if (vectors.every((v) => v === vectors[0]) && round >= 1) return round;
  }
  return -1;
}

async function runSeed(seed) {
  const r = rng(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const base = { ms: 1_800_000_000_000 + Math.floor(r() * 1e9) };
  const labels = ["MacBook", "Mac Mini", "Studio"];
  const hosts = [];
  for (const label of labels) {
    const skew = Math.floor((r() * 2 - 1) * MAX_SKEW_MS);
    hosts.push(await TestHost.create({ label, clock: () => base.ms + skew }));
  }
  let crashArmed = false;
  syncStore.testHooks.step = (point) => {
    if (crashArmed && r() < 0.35) {
      crashArmed = false;
      stats.crashes += 1;
      throw new Error(`injected crash at ${point}`);
    }
  };
  const pairs = [];
  try {
    const project = hosts[0].command("project.create", { name: "P", task_prefix: "KAI" });
    const tasks = [];
    for (let i = 0; i < 2; i += 1) tasks.push(hosts[0].createTask(project.project_id, `seed ${i}`).task_id);
    for (let i = 0; i < hosts.length; i += 1) for (let j = i + 1; j < hosts.length; j += 1) pairs.push({ i, j, link: null });
    const connect = async (p) => {
      if (p.link?.open) return;
      p.link = linkPair(hosts[p.i], hosts[p.j]);
      await p.link.connect();
    };
    for (const p of pairs) await connect(p);
    for (const h of hosts.slice(1)) await h.engine.addProject(project.project_id);

    const steps = 25 + Math.floor(r() * 15);
    for (let s = 0; s < steps; s += 1) {
      base.ms += Math.floor(r() * 5_000);
      const h = pick(hosts);
      const roll = r();
      try {
        if (roll < 0.2) {
          tasks.push(h.createTask(project.project_id, `t${s}`).task_id);
          stats.creates += 1;
        } else if (roll < 0.55) {
          const id = pick(tasks);
          if (h.task(id) === undefined) continue;
          const field = pick(["title", "priority", "summary", "pinned", "archived", "order_key", "status"]);
          const value = { title: `title ${seed}-${s}`, priority: pick(PRIORITIES), summary: r() < 0.2 ? null : `sum ${s}`, pinned: r() < 0.5, archived: r() < 0.3, order_key: `o${Math.floor(r() * 1000)}`, status: pick(STATUSES) }[field];
          h.updateTask(id, { [field]: value });
          stats.edits += 1;
        } else if (roll < 0.7) {
          const p = pick(pairs);
          if (p.link?.open) {
            p.link.cut();
            stats.partitions += 1;
          } else await connect(p);
        } else if (roll < 0.8) {
          crashArmed = true;
          await h.engine.syncNow();
        } else {
          await h.engine.syncNow();
        }
      } catch (error) {
        // Domain refusals (an illegal status move) are part of the input space, not failures.
        if (!/E_|transition|may not|cannot|not allowed/i.test(String(error?.code ?? "") + String(error?.message ?? ""))) throw error;
        stats.refused += 1;
      }
    }
    crashArmed = false;
    for (const p of pairs) await connect(p);
    const rounds = await quiesce(hosts);
    assert.notEqual(rounds, -1, `seed ${seed}: hosts did not reach the same vector`);
    const dumps = hosts.map((h) => h.dump());
    for (let i = 1; i < hosts.length; i += 1) assert.deepEqual(dumps[i], dumps[0], `seed ${seed}: ${labels[i]} differs from ${labels[0]}`);
    for (const h of hosts) {
      const dup = h.db.prepare("SELECT key, count(*) AS n FROM tasks GROUP BY key HAVING n > 1").all();
      assert.deepEqual(dup, [], `seed ${seed}: duplicate local keys on ${h.label}`);
      const provisional = h.db.prepare("SELECT key FROM tasks WHERE canonical_key IS NOT NULL").all();
      assert.deepEqual(provisional, [], `seed ${seed}: provisional keys left on ${h.label}`);
    }
    stats.renamed += dumps[0].tasks.filter((t) => t.renamed_from !== null).length;
    return dumps[0].tasks.length;
  } finally {
    syncStore.testHooks.step = null;
    for (const p of pairs) p.link?.cut();
    for (const h of hosts) await h.close();
  }
}

test(`M21-C1: three hosts converge over ${ONE === undefined ? RUNS : 1} seeded runs`, { timeout: 30 * 60_000 }, async () => {
  const seeds = ONE === undefined ? Array.from({ length: RUNS }, (_, i) => i + 1) : [Number(ONE)];
  let tasks = 0;
  for (const seed of seeds) {
    try {
      tasks += await runSeed(seed);
    } catch (error) {
      console.error(`M21-C1 failing seed: ${seed} (rerun with KAIROS_SYNC_SEED=${seed})`);
      throw error;
    }
  }
  console.log(`M21-C1: ${seeds.length} runs converged, ${tasks} tasks compared; ${JSON.stringify(stats)}`);
  if (ONE === undefined && seeds.length >= 100) {
    // The run must exercise what it claims: collisions, crashes inside apply, partitions, edits.
    assert.ok(stats.renamed > 0 && stats.crashes > 0 && stats.partitions > 0 && stats.edits > stats.refused, JSON.stringify(stats));
  }
});
