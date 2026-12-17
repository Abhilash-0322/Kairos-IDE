// Seeds M5 storage under a kairosd support root before kairosd starts (KAI-033: the Identity
// group reads M5 since outline 1.3). It writes through the real storage workers with M8's
// handlers, plus KAI-034's test module for session.create, the only way an agent exists until
// outline 1.7. kairosd is not running while this holds storage open; the lock path it passes is
// the one kairosd's step 1 takes (storage never opens that file).
import { join } from "node:path";
import { APP_PROJECT_ID, DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { openStorage } from "@kairos/storage";
import { MACHINE, TEST_MODULE, meta } from "./identity-helpers.mjs";

const PROJECTS = ["Kairos", "Focus Queue", "Notebook"];

/**
 * Three projects, `tasks` tasks spread across them, and one agent per task with a bound
 * provider conversation. Returns what M5 holds, read back through storage's own queries.
 */
export async function seedIdentityStore(support, { tasks = 10 } = {}) {
  const storage = await openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE],
  });
  try {
    const run = async (name, args) => (await storage.command(name, args, meta(name, args))).result;
    const projects = [];
    for (const name of PROJECTS) {
      const project = await run("project.create", { name });
      const repo = await run("project.add_repository", {
        project_id: project.project_id,
        repository: { machine_id: MACHINE, common_dir: `/repos/${project.project_id}/.git`, primary_path: `/repos/${project.project_id}` },
      });
      projects.push({ ...project, repository_id: repo.repository_id });
    }
    const taskIds = [];
    const agentIds = [];
    const sessionIds = [];
    for (let i = 0; i < tasks; i += 1) {
      const task = await run("task.create", { project_id: projects[i % projects.length].project_id, title: `Seed task ${i + 1}` });
      const session = await run("session.create", { task_id: task.task_id, agent_id: null, provider: i % 2 === 0 ? "codex" : "claude", title: `Agent ${i + 1}` });
      await storage.apply("agent.bind_provider_identity", { agent_id: session.agent_id, provider_session_id: `provider-conversation-${i + 1}` });
      taskIds.push(task.task_id);
      agentIds.push(session.agent_id);
      sessionIds.push(session.session_id);
    }
    // KAI-187: every database also holds the built-in All project (migration 0023); `projects` is
    // the three this seed made, and `builtIn` is All, so a test that reads project.list adds it.
    const listed = await storage.query("project.list", { after: null, limit: 1000 });
    return {
      projects: listed.filter((p) => p.project_id !== APP_PROJECT_ID),
      builtIn: listed.filter((p) => p.project_id === APP_PROJECT_ID),
      tasks: await Promise.all(taskIds.map((task_id) => storage.query("task.get", { task_id }))),
      agents: await Promise.all(agentIds.map((agent_id) => storage.query("agent.get", { agent_id }))),
      /** Each agent's session from session.create, in agent order (KAI-088 lane 3 capture tests). */
      sessions: sessionIds,
    };
  } finally {
    await storage.close();
  }
}

/** The KSP views M4 section 6.2 serves for these M5 rows: Task without M8's key and agents; Agent with kairosd's runtime. */
export const kspTask = (t) => ({ task_id: t.task_id, project_id: t.project_id, title: t.title, status: t.status, order_key: t.order_key, revision: t.revision });
export const kspAgent = (a, runtime = null) => ({ agent_id: a.agent_id, task_id: a.task_id, provider: a.provider, provider_session_id: a.provider_session_id, runtime });
