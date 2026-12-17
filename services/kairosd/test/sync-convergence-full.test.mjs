// KAI-193 R1, M21-C1 (expanded; review finding M8): convergence of every synced row on every host.
//
// Three in-process hosts (real storage core, real capture triggers, real SyncEngineImpl, the real
// M8 domain and M6 library handlers), sometimes a fourth that joins late, run random histories:
// - shared edits on every shared table: projects (create, the FQ import's prefix change, rename),
//   tasks (create, edit), library_links (add, unlink, delete) and artifacts (commit, delete);
// - deletes and tombstones (library and artifact deletes, schedule cancels);
// - competing unique values made while hosts are apart: project task prefixes, library link
//   positions, artifact supersedes chains, task keys;
// - rows that predate migration 0024 (no log entries: only a snapshot carries them), some of them
//   bulky, so snapshots run past one 192 KiB page;
// - owned rows (repositories, project_repositories, schedules) that reach other hosts' peer_* mirrors;
// - addProject in the middle of a run, random partitions and reconnects, crashes inside apply,
//   real restarts (TestHost.reopen), clocks up to 2 minutes apart;
// - log pruning after 30 days followed by a late joiner that must resnapshot.
// After every link is restored, every host keeps every project, and the hosts are quiet, each host
// must hold: the same canonical dump of every shared table; an empty sync_pending; unique, non-
// provisional task keys; and, for each owned table and each other host, a peer_* mirror equal to
// that host's own rows (synced fields), with no mirror rows of itself.
//
// KAIROS_SYNC_SEEDS=<n> overrides the 1,000 runs; KAIROS_SYNC_SEED=<s> runs one seed and prints it.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { LIBRARY_HANDLER_MODULE } from "@kairos/library";
import { captureSpecs } from "../dist/sync/registry.js";
import { captureRowId } from "../dist/sync/store.js";
import { ALL, TestHost, linkPair, rng, syncStore } from "./sync-helpers.mjs";

const RUNS = Number(process.env.KAIROS_SYNC_SEEDS ?? 1000);
const ONE = process.env.KAIROS_SYNC_SEED;
const MAX_SKEW_MS = 120_000;
const DAY_MS = 24 * 60 * 60_000;
const STATUSES = ["todo", "in_progress", "blocked", "review", "resolved", "cancelled", "backlog"];
const PRIORITIES = ["critical", "high", "medium", "low"];
const PREFIXES = ["KAA", "KAB", "KAC"];
const PATHS = ["plan.md", "design.md", "notes/a.md"];
const REFUSAL = /E_|transition|may not|cannot|not allowed/i;
const stats = { runs: 0, crashes: 0, restarts: 0, refused: 0, edits: 0, creates: 0, deletes: 0, partitions: 0, added: 0, bulky: 0, pruned: 0, joiners: 0, renamed: 0, owned: 0 };

const library = await import(LIBRARY_HANDLER_MODULE);
const long = (n, seed) => `${seed}-`.repeat(Math.ceil(n / (String(seed).length + 1))).slice(0, n);
const hash = (text) => createHash("sha256").update(text).digest("hex");
const refuse = (message) => {
  throw Object.assign(new Error(message), { code: "E_CONFLICT" });
};

/**
 * Writes the test needs that no M8 command offers, each in a real writer transaction (so capture
 * runs exactly as for any handler). Each one names the product path it mirrors.
 */
const fixture = {
  handlers: {
    // development/fq-storage.ts: the FQ import sets a project's prefix when no other project uses it.
    "r1.project_prefix"(tx, { project_id: id, task_prefix: prefix }) {
      if (tx.get("SELECT 1 FROM projects WHERE task_prefix = ? AND id <> ?", prefix, id) !== undefined) refuse("prefix taken here");
      tx.run("UPDATE projects SET task_prefix = ? WHERE id = ?", prefix, id);
    },
    // A shared field edit on projects (section 4: name is shared, per-field last writer wins).
    "r1.project_rename"(tx, { project_id: id, name }) {
      tx.run("UPDATE projects SET name = ?, revision = revision + 1 WHERE id = ?", name, id);
    },
    // Rows that predate 0024: written with capture off, then recorded by sync.baseline at startup.
    "r1.legacy"(tx, { project_id: id, name, task_prefix: prefix, tasks, links, at }) {
      tx.sync.suppress(() => {
        if (tx.get("SELECT 1 FROM projects WHERE task_prefix = ?", prefix) !== undefined) refuse("prefix taken here");
        tx.run("INSERT INTO projects (id, name, settings_scope, created_at, task_prefix) VALUES (?, ?, NULL, ?, ?)", id, name, at, prefix);
        tx.run("INSERT INTO sync_subscriptions (project_id, subscribed_at) VALUES (?, ?)", id, at);
        tasks.forEach((t, i) =>
          tx.run(
            "INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at, summary) VALUES (?, ?, ?, ?, 'todo', ?, ?, ?, ?)",
            t.id, id, `${prefix}-${String(i + 1).padStart(3, "0")}`, t.title, `a${i}`, at + i, at + i, t.summary,
          ),
        );
        links.forEach((l, i) =>
          tx.run(
            "INSERT INTO library_links (id, project_id, target_kind, target, label, link_type, position, producer_kind, created_at) VALUES (?, ?, 'url', ?, ?, 'reference', ?, 'user', ?)",
            l.id, id, l.target, l.label, i + 1, at + i,
          ),
        );
      });
    },
    // Owned rows: a repository registered on this host and its project link (catalog rows).
    "r1.repo_add"(tx, { id, project_id: projectId, path, origin_url: origin }) {
      tx.run("INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at, origin_url) VALUES (?, ?, ?, ?, ?, ?)", id, tx.sync.hostId, `${path}/.git`, path, tx.now(), origin);
      tx.run("INSERT INTO project_repositories (project_id, repository_id) VALUES (?, ?)", projectId, id);
    },
    "r1.repo_ref"(tx, { id, ref }) {
      tx.run("UPDATE repositories SET integration_ref = ? WHERE id = ?", ref, id);
    },
    // Owned rows scoped to a task: schedule/store.ts create, finish and cancel (delete while pending).
    "r1.schedule_add"(tx, { id, task_id: taskId, title, fire_at: fireAt }) {
      tx.run(
        "INSERT INTO schedules (id, action, task_id, title, prompt, provider, provider_options_json, fire_at, created_at, updated_at) VALUES (?, 'launch', ?, ?, 'go', 'claude', '{}', ?, ?, ?)",
        id, taskId, title, fireAt, tx.now(), tx.now(),
      );
    },
    "r1.schedule_finish"(tx, { id }) {
      tx.run("UPDATE schedules SET state = 'completed', finished_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND state = 'pending'", tx.now(), tx.now(), id);
    },
    "r1.schedule_cancel"(tx, { id }) {
      tx.run("DELETE FROM schedules WHERE id = ? AND state = 'pending'", id);
    },
  },
};

/** The projects a host keeps, read from its database (the engine caches subscribedProjects()). */
const keptIds = (h) => new Set([ALL, ...h.db.prepare("SELECT project_id FROM sync_subscriptions").all().map((x) => x.project_id)]);

function prep(host) {
  host.writer.register(library);
  host.writer.register(fixture);
  return host;
}

const vectorOf = async (h) => JSON.stringify(Object.entries(await h.storage.query("sync.vector")).sort());

async function quiesce(hosts) {
  for (let round = 0; round < 12; round += 1) {
    for (const h of hosts) await h.engine.syncNow();
    const vectors = await Promise.all(hosts.map(vectorOf));
    const waiting = hosts.some((h) => h.db.prepare("SELECT count(*) AS n FROM sync_subscriptions WHERE needs_snapshot = 1").get().n > 0);
    if (round >= 1 && !waiting && vectors.every((v) => v === vectors[0])) return round;
  }
  return -1;
}

/** Synced fields of one owned row, keyed by its capture row id. */
function ownedRows(db, spec, sql, ...params) {
  const out = {};
  for (const r of db.prepare(sql).all(...params)) out[r.__id ?? captureRowId(spec, r)] = Object.fromEntries(spec.fields.map((f) => [f, r[f] ?? null]));
  return out;
}

/** Every check of the expanded M21-C1, on hosts that are linked, quiet and keep every project. */
function compareAll(hosts, seed) {
  const specs = captureSpecs();
  const names = hosts.map((h) => h.label);
  // Waiting changes first: their reasons say why a dump would differ.
  for (const h of hosts) {
    const parked = h.db.prepare("SELECT reason, detail FROM sync_pending").all();
    assert.deepEqual(parked, [], `seed ${seed}: changes still waiting on ${h.label}`);
    // Snapshot rows that could not merge (0027's sync_pending_rows, R1 M3) must have merged too.
    const rowsWaiting = h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_pending_rows'").get() === undefined
      ? []
      : h.db.prepare("SELECT table_name, row_id, substr(reason, 1, 80) AS reason FROM sync_pending_rows").all();
    assert.deepEqual(rowsWaiting, [], `seed ${seed}: snapshot rows still waiting on ${h.label}`);
  }
  const dumps = hosts.map((h) => h.dump());
  for (let i = 1; i < hosts.length; i += 1) assert.deepEqual(dumps[i], dumps[0], `seed ${seed}: shared tables on ${names[i]} differ from ${names[0]}`);
  for (const h of hosts) {
    assert.deepEqual(h.db.prepare("SELECT key, count(*) AS n FROM tasks GROUP BY key HAVING n > 1").all(), [], `seed ${seed}: duplicate local keys on ${h.label}`);
    assert.deepEqual(h.db.prepare("SELECT key FROM tasks WHERE canonical_key IS NOT NULL").all(), [], `seed ${seed}: provisional keys left on ${h.label}`);
    const projects = h.db.prepare("SELECT id FROM projects").all().map((r) => r.id);
    const kept = keptIds(h);
    assert.deepEqual(projects.filter((p) => !kept.has(p)), [], `seed ${seed}: ${h.label} does not keep every project (test setup)`);
  }
  for (const spec of specs.filter((s) => s.class === "owned")) {
    const mirror = `peer_${spec.table}`;
    for (const origin of hosts) {
      const truth = ownedRows(origin.db, spec, `SELECT * FROM ${spec.table}`);
      for (const h of hosts) {
        if (h === origin) {
          assert.equal(h.db.prepare(`SELECT count(*) AS n FROM ${mirror} WHERE host_id = ?`).get(h.hostId).n, 0, `seed ${seed}: ${h.label} mirrors its own ${spec.table}`);
          continue;
        }
        const held = ownedRows(h.db, spec, `SELECT *, id AS __id FROM ${mirror} WHERE host_id = ?`, origin.hostId);
        assert.deepEqual(held, truth, `seed ${seed}: ${h.label}'s ${mirror} differs from ${origin.label}'s ${spec.table}`);
      }
    }
  }
}

async function runSeed(seed) {
  const r = rng(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const chance = (p) => r() < p;
  const base = { ms: 1_800_000_000_000 + Math.floor(r() * 1e9) };
  const labels = ["MacBook", "Mac Mini", "Studio", "Late"];
  const hosts = [];
  const clockOf = () => {
    const skew = Math.floor((r() * 2 - 1) * MAX_SKEW_MS);
    return () => base.ms + skew;
  };
  for (const label of labels.slice(0, 3)) hosts.push(prep(await TestHost.create({ label, clock: clockOf() })));
  let crashArmed = false;
  syncStore.testHooks.step = (point) => {
    if (crashArmed && r() < 0.35) {
      crashArmed = false;
      stats.crashes += 1;
      throw new Error(`injected crash at ${point}`);
    }
  };
  const pairs = [];
  const addPairs = (n) => {
    for (let i = 0; i < n; i += 1) if (!pairs.some((p) => p.i === i && p.j === n)) pairs.push({ i, j: n, link: null });
  };
  const connect = async (p) => {
    if (p.link?.open) return;
    p.link = linkPair(hosts[p.i], hosts[p.j]);
    await p.link.connect();
  };
  const cutHost = (i) => {
    for (const p of pairs) if ((p.i === i || p.j === i) && p.link?.open) p.link.cut();
  };
  const restart = async (i) => {
    cutHost(i);
    await hosts[i].engine.stop();
    hosts[i] = prep(await TestHost.reopen(hosts[i]));
    stats.restarts += 1;
  };
  const tryRun = async (fn) => {
    try {
      await fn();
    } catch (error) {
      // Domain refusals (an illegal status move, a prefix taken here) are inputs, not failures.
      if (!REFUSAL.test(String(error?.code ?? "") + String(error?.message ?? ""))) throw error;
      stats.refused += 1;
    }
  };
  // What each host can write to: projects it holds and keeps.
  const keptHere = (h) => [...keptIds(h)].filter((p) => h.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(p) !== undefined && p !== "00000000-0000-7000-8000-000000000000");
  const tasksIn = (h, p) => h.db.prepare("SELECT id FROM tasks WHERE project_id = ?").all(p).map((x) => x.id);

  try {
    // Rows from before 0024 on some hosts; bulky ones push a project past one snapshot page.
    for (const h of hosts) {
      if (!chance(0.5)) continue;
      const bulky = chance(0.25);
      if (bulky) stats.bulky += 1;
      const n = bulky ? 70 + Math.floor(r() * 40) : 2 + Math.floor(r() * 6);
      const at = base.ms - DAY_MS * (40 + Math.floor(r() * 20));
      await tryRun(async () => {
        h.writer.apply("r1.legacy", {
          project_id: randomUUID(),
          name: `legacy ${h.label}`,
          task_prefix: pick(["LGA", "LGB"]),
          at,
          tasks: Array.from({ length: n }, (_, i) => ({ id: randomUUID(), title: `old ${i}`, summary: bulky ? long(1500 + Math.floor(r() * 500), seed + i) : null })),
          links: Array.from({ length: bulky ? 40 : 2 }, (_, i) => ({ id: randomUUID(), target: `https://example.com/${long(bulky ? 1800 : 20, i)}`, label: `link ${i}` })),
        });
        await h.storage.apply("sync.baseline", {});
      });
    }
    const project = hosts[0].command("project.create", { name: "P", task_prefix: "KAI" });
    for (let i = 0; i < 2; i += 1) hosts[0].createTask(project.project_id, `seed ${i}`);
    for (let j = 1; j < hosts.length; j += 1) addPairs(j);
    for (const p of pairs) await connect(p);
    // Some hosts keep P from the start; the others add it mid-run or at the end.
    for (const h of hosts.slice(1)) if (chance(0.6)) await h.engine.addProject(project.project_id);

    const steps = 30 + Math.floor(r() * 20);
    for (let s = 0; s < steps; s += 1) {
      base.ms += Math.floor(r() * 5_000);
      const hi = Math.floor(r() * hosts.length);
      const h = hosts[hi];
      const roll = r();
      const projects = keptHere(h);
      const p = projects.length > 0 ? pick(projects) : null;
      await tryRun(async () => {
        if (roll < 0.12 && p !== null) {
          h.createTask(p, `t${s}`, chance(0.2) ? { summary: long(1200, s) } : {});
          stats.creates += 1;
        } else if (roll < 0.3 && p !== null) {
          const ids = tasksIn(h, p);
          if (ids.length === 0) return;
          const id = pick(ids);
          const field = pick(["title", "priority", "summary", "pinned", "archived", "order_key", "status"]);
          const value = { title: `title ${seed}-${s}`, priority: pick(PRIORITIES), summary: chance(0.2) ? null : `sum ${s}`, pinned: chance(0.5), archived: chance(0.3), order_key: `o${Math.floor(r() * 1000)}`, status: pick(STATUSES) }[field];
          h.updateTask(id, { [field]: value });
          stats.edits += 1;
        } else if (roll < 0.34) {
          h.command("project.create", { name: `proj ${s}`, task_prefix: pick(PREFIXES) });
          stats.creates += 1;
        } else if (roll < 0.37 && p !== null) {
          h.writer.apply("r1.project_prefix", { project_id: p, task_prefix: pick(PREFIXES) });
          stats.edits += 1;
        } else if (roll < 0.4 && p !== null) {
          h.writer.apply("r1.project_rename", { project_id: p, name: `name ${seed}-${s}` });
          stats.edits += 1;
        } else if (roll < 0.47 && p !== null) {
          const ids = tasksIn(h, p);
          h.command("library.add_link", { id: randomUUID(), project_id: p, module_id: null, origin_task_id: ids.length > 0 && chance(0.5) ? pick(ids) : null, target_kind: "url", target: `https://example.com/${s}`, label: `link ${s}`, link_type: "reference", producer_kind: "user", producer_id: null });
          stats.creates += 1;
        } else if (roll < 0.5 && p !== null) {
          const links = h.db.prepare("SELECT id FROM library_links WHERE project_id = ?").all(p);
          if (links.length === 0) return;
          if (chance(0.5)) h.command("library.remove_link", { link_id: pick(links).id });
          else {
            h.command("library.delete_item", { id: pick(links).id });
            stats.deletes += 1;
          }
        } else if (roll < 0.56 && p !== null) {
          const path = pick(PATHS);
          h.command("library.commit_artifact", { id: randomUUID(), project_id: p, module_id: null, origin_task_id: null, workspace_id: null, kind: "document", relative_path: path, hash: hash(`${seed}-${s}-${hi}`), size: 10, media_type: "text/markdown", retention_class: "task", redaction: "clean", producer_kind: "user", producer_id: null, label: path, doc_role: null });
          stats.creates += 1;
        } else if (roll < 0.58 && p !== null) {
          const arts = h.db.prepare("SELECT id FROM artifacts WHERE project_id = ?").all(p);
          if (arts.length === 0) return;
          h.command("library.delete_item", { id: pick(arts).id });
          stats.deletes += 1;
        } else if (roll < 0.61) {
          const repos = h.db.prepare("SELECT id FROM repositories").all();
          if (repos.length > 0 && chance(0.5)) h.writer.apply("r1.repo_ref", { id: pick(repos).id, ref: `refs/heads/b${s}` });
          else if (p !== null) h.writer.apply("r1.repo_add", { id: randomUUID(), project_id: p, path: `/tmp/r1/${seed}/${hi}/${s}`, origin_url: `https://github.com/example/r${s % 3}` });
          stats.owned += 1;
        } else if (roll < 0.66 && p !== null) {
          const pending = h.db.prepare("SELECT s.id FROM schedules s JOIN tasks t ON t.id = s.task_id WHERE t.project_id = ? AND s.state = 'pending'").all(p);
          const ids = tasksIn(h, p);
          if (pending.length > 0 && chance(0.5)) {
            const id = pick(pending).id;
            if (chance(0.5)) h.writer.apply("r1.schedule_finish", { id });
            else {
              h.writer.apply("r1.schedule_cancel", { id });
              stats.deletes += 1;
            }
          } else if (ids.length > 0) h.writer.apply("r1.schedule_add", { id: randomUUID(), task_id: pick(ids), title: `sched ${s}`, fire_at: base.ms + DAY_MS });
          stats.owned += 1;
        } else if (roll < 0.76) {
          const pair = pick(pairs);
          if (pair.link?.open) {
            pair.link.cut();
            stats.partitions += 1;
          } else await connect(pair);
        } else if (roll < 0.8) {
          // addProject mid-run: a project this host does not keep yet.
          const kept = keptIds(h);
          const missing = h.db.prepare("SELECT id FROM projects").all().map((x) => x.id).filter((id) => !kept.has(id));
          if (missing.length === 0) return;
          await h.engine.addProject(pick(missing));
          stats.added += 1;
        } else if (roll < 0.87) {
          crashArmed = true;
          await h.engine.syncNow();
          if (crashArmed === false && chance(0.5)) await restart(hi); // the crash took the process down
          crashArmed = false;
        } else if (roll < 0.9) {
          await restart(hi);
        } else {
          await h.engine.syncNow();
        }
      });
    }
    crashArmed = false;

    // Pruning, then a Mac that joins after it: its pulls answer resnapshot, so snapshots carry all.
    if (chance(0.25)) {
      for (const pair of pairs) await connect(pair);
      for (const h of hosts) for (const id of h.db.prepare("SELECT id FROM projects").all().map((x) => x.id)) if (!keptIds(h).has(id)) await h.engine.addProject(id);
      assert.notEqual(await quiesce(hosts), -1, `seed ${seed}: hosts did not settle before pruning`);
      base.ms += 31 * DAY_MS;
      for (const h of hosts) stats.pruned += (await h.engine.prune()).pruned;
      hosts.push(prep(await TestHost.create({ label: labels[3], clock: clockOf() })));
      addPairs(hosts.length - 1);
      stats.joiners += 1;
      const first = Math.floor(r() * (hosts.length - 1));
      await connect(pairs.find((x) => x.j === hosts.length - 1 && x.i === first));
    }

    // The end: every link up, every host keeps every project, the hosts quiet.
    for (const pair of pairs) await connect(pair);
    for (let round = 0; round < 3; round += 1) {
      for (const h of hosts) {
        const kept = keptIds(h);
        for (const id of h.db.prepare("SELECT id FROM projects").all().map((x) => x.id)) if (!kept.has(id)) await h.engine.addProject(id);
      }
      await quiesce(hosts);
    }
    const rounds = await quiesce(hosts);
    assert.notEqual(rounds, -1, `seed ${seed}: hosts did not reach the same vector`);
    compareAll(hosts, seed);
    stats.renamed += hosts[0].dump().tasks.filter((t) => t.renamed_from !== null).length;
    stats.runs += 1;
    return hosts[0].dump().tasks.length;
  } finally {
    syncStore.testHooks.step = null;
    for (const pair of pairs) pair.link?.cut();
    for (const h of hosts) await h.close();
  }
}

test(`M21-C1 (expanded): hosts converge on all shared, owned and mirrored state over ${ONE === undefined ? RUNS : 1} seeded runs`, { timeout: 30 * 60_000 }, async () => {
  const seeds = ONE === undefined ? Array.from({ length: RUNS }, (_, i) => i + 1) : [Number(ONE)];
  let tasks = 0;
  for (const seed of seeds) {
    try {
      tasks += await runSeed(seed);
    } catch (error) {
      console.error(`M21-C1 (expanded) failing seed: ${seed} (rerun with KAIROS_SYNC_SEED=${seed})`);
      throw error;
    }
  }
  console.log(`M21-C1 (expanded): ${seeds.length} runs converged, ${tasks} tasks compared; ${JSON.stringify(stats)}`);
  if (ONE === undefined && seeds.length >= 100) {
    // The run must exercise what it claims.
    for (const k of ["crashes", "restarts", "deletes", "partitions", "added", "bulky", "pruned", "joiners", "renamed", "owned"]) assert.ok(stats[k] > 0, `${k} never happened: ${JSON.stringify(stats)}`);
    assert.ok(stats.edits > stats.refused, JSON.stringify(stats));
  }
});
