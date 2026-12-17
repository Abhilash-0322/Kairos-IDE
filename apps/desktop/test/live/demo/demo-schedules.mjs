// KAI-128 lane 3: the demo daemon's schedules (schedule.*) and report schedules and runs
// (report.schedules, report.list, report.schedule_set), so the Schedule page has something to
// draw: two projects, five tasks, a repeating launch, two one-shots, a pending resume, a daily
// and a weekly report, and past runs with all four outcomes. Times are relative to `now()`.
// Like the rest of the demo it keeps state for one page load and checks only what the page uses.
import { refuse } from "./demo-errors.mjs";

const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const AGENT = { quiet: "6bd0a352", working: "5e21c9a4" };

/**
 * `tasks` and `projects` are the daemon's maps; `ids` is demo-fixtures IDS. `mutate` is the
 * daemon's receipt wrapper, `uuidv7` and `iso` its clocks.
 */
export function createScheduleState({ now, iso, uuidv7, mutate, ids, tasks, agents, builds = false, drainQueued = () => false }) {
  const at = (ms) => new Date(ms).toISOString();
  const t0 = now();
  const quarter = 15 * MINUTE;
  const soon = (ms) => Math.round((t0 + ms) / quarter) * quarter;
  const hourFloor = Math.floor(t0 / HOUR) * HOUR;
  const task = (alias) => tasks.get(ids.tasks[alias]);
  const agentFor = (prefix) => [...agents.values()].find((a) => a.agent_id.startsWith(prefix));

  const base = (alias, fields) => {
    const row = task(alias);
    return {
      id: uuidv7(), action: "launch", task_id: row.task_id, task_key: row.key, task_title: row.title, project_id: row.project_id,
      title: "", prompt: "", prompt_truncated: false, provider: "claude", provider_options: null, fire_at: at(soon(HOUR)),
      repeat_every_ms: null, expires_at: null, target: null, state: "pending", last_fired_at: null, claimed_at: null, finished_at: null,
      outcome_detail: null, created_at: at(t0 - DAY), updated_at: at(t0 - DAY), revision: 0, ...fields,
    };
  };
  const target = (prefix) => {
    const agent = agentFor(prefix);
    return {
      agent_id: agent?.agent_id ?? uuidv7(), agent_title: agent?.title ?? "Lane A", session_id: agent?.runtime?.session_id ?? uuidv7(),
      runtime_epoch: agent?.runtime?.runtime_epoch ?? 1, provider_session_id: "6f1c9e0a-1d5e-4b1e-9f3a-2b7c4d5e6f70", workspace_path: "/Users/demo/kairos/.worktrees/a",
    };
  };

  const schedules = new Map();
  const add = (row) => { schedules.set(row.id, row); return row; };
  const runs = [];
  const reportSchedules = new Map();
  const addReport = (row) => reportSchedules.set(row.id, row);
  const reportRuns = [];
  const nextRun = (minute, day) => {
    const d = new Date(t0);
    for (let i = 0; i < 8; i += 1) {
      const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, Math.floor(minute / 60), minute % 60);
      if ((day === null || c.getDay() === day) && c.getTime() >= t0) return at(c.getTime());
    }
    return at(t0 + DAY);
  };

  // The empty scenario has no tasks: every schedule list stays empty, the page's empty state.
  if (task("workbench") !== undefined) {
    const sweep = add(base("workbench", {
      title: "CI sweep", prompt: "Run ci:fast on main, then report any failure with its log tail.", repeat_every_ms: 4 * HOUR,
      fire_at: at(hourFloor - 3 * HOUR), last_fired_at: at(hourFloor - 3 * HOUR),
    }));
    add(base("terminal", { title: "Review fixes", prompt: "Apply the review fixes from the PR thread and push the branch.", fire_at: at(soon(2 * HOUR)) }));
    add(base("release", { title: "Release notes draft", prompt: "Draft the release notes from the merged PRs since the last tag.", provider: "codex", fire_at: at(soon(26 * HOUR)) }));
    add(base("network", {
      action: "resume", title: "Morning follow-up", prompt: "Continue with the reconnect test; post the timings when done.", fire_at: at(soon(5 * HOUR)),
      expires_at: at(soon(5 * HOUR) + 30 * MINUTE), target: target(AGENT.quiet),
    }));
    add(base("network", {
      action: "resume", title: "Check the relay", prompt: "Check the relay logs for dropped frames.", fire_at: at(hourFloor - 9 * HOUR),
      expires_at: at(hourFloor - 9 * HOUR + 30 * MINUTE), target: target(AGENT.quiet), state: "claimed", claimed_at: at(hourFloor - 9 * HOUR + 1_000),
    }));

    const run = (alias, fields) => {
      const row = alias === null ? null : task(alias);
      return {
        id: uuidv7(), schedule_id: null, action: "launch", kind: "timer", title: "", detail: "", task_id: row?.task_id ?? null, task_key: row?.key ?? null,
        project_id: row?.project_id ?? null, agent_id: null, ...fields,
      };
    };
    runs.push(
      run("workbench", { schedule_id: sweep.id, kind: "interval", title: "CI sweep", detail: `Launched the Claude agent for ${task("workbench").key}.`, scheduled_at: at(hourFloor - 7 * HOUR), recorded_at: at(hourFloor - 7 * HOUR + 2_000), outcome: "completed" }),
      run("workbench", { schedule_id: sweep.id, kind: "interval", title: "CI sweep", detail: `Launched the Claude agent for ${task("workbench").key}.`, scheduled_at: at(hourFloor - 3 * HOUR), recorded_at: at(hourFloor - 3 * HOUR + 2_000), outcome: "completed" }),
      run("shell", { title: "Verify the shell fix", detail: "Ran into an error: the worktree is locked by another agent.", scheduled_at: at(hourFloor - 20 * HOUR), recorded_at: at(hourFloor - 20 * HOUR + 3_000), outcome: "failed" }),
      run("providers", { title: "Provider smoke test", detail: `${task("providers").key} is no longer in this Kairos; the launch was dropped.`, scheduled_at: at(hourFloor - 30 * HOUR), recorded_at: at(hourFloor - 30 * HOUR + 1_000), outcome: "skipped" }),
    );

    // Report schedules: a daily activity report for everything, and a weekly token report for Kairos.
    const weekday = (new Date(t0).getDay() + 2) % 7;
    const daily = { id: uuidv7(), kind: "user", scope: { type: "all", id: null }, params: {}, cadence: "daily", at_minute: 8 * 60, weekday: null, enabled: true, last_run_at: null, next_run_at: nextRun(480, null) };
    addReport(daily);
    addReport({ id: uuidv7(), kind: "token_usage", scope: { type: "project", id: ids.projects.kairos }, params: {}, cadence: "weekly", at_minute: 9 * 60 + 30, weekday, enabled: true, last_run_at: null, next_run_at: nextRun(570, weekday) });
    const lastMorning = (daysBack) => { const d = new Date(t0); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysBack, 8, 0).getTime(); };
    const reportRun = (fields) => ({
      id: uuidv7(), kind: "user", scope: { type: "all", id: null }, period: null, params: {}, trigger: "scheduled", schedule_id: daily.id,
      phase: "completed", message: "completed", error: null, finished_at: null, artifact: null, unread: false, ...fields,
    });
    reportRuns.push(
      reportRun({ started_at: at(lastMorning(1)), updated_at: at(lastMorning(1) + 40_000), finished_at: at(lastMorning(1) + 40_000), message: "Wrote the activity report for yesterday." }),
      reportRun({ phase: "interrupted", message: "Kairos quit before the report finished.", started_at: at(lastMorning(2)), updated_at: at(lastMorning(2) + 9_000), finished_at: at(lastMorning(2) + 9_000) }),
    );
    daily.last_run_at = reportRuns[0].started_at;
  }

  // KAI-246: `?builds=1` queues this Mac's heavy builds: one running, three waiting. The owed drain
  // joins them once Drain now is pressed.
  const buildRow = (id, alias, title, kind, startIn, lengthMin, fields = {}) => {
    const row = alias === null ? null : task(alias);
    const start = t0 + startIn * MINUTE, waiting = startIn > 0;
    return {
      id, title, kind, state: waiting ? "waiting" : "running", ahead: 0, why: null,
      task_id: row?.task_id ?? null, task_key: row?.key ?? null, task_title: row?.title ?? null, project_id: row?.project_id ?? null,
      agent_id: null, agent_title: row === null ? null : "Lane A", provider: row === null ? null : "claude",
      queued_at: at(t0 - 9 * MINUTE), started_at: waiting ? null : at(start), expected_start: at(start), expected_end: at(start + lengthMin * MINUTE),
      start_known: true, estimate: "own", ...fields,
    };
  };
  const buildRows = () => [
    ...(builds ? [buildRow("b-ios", "workbench", "iPhone app build", "ios", -5, 12, { why: "Puts the orchestrator controls on the phone" })] : []),
    ...(drainQueued() ? [buildRow("b-drain", null, "Drain", "drain", builds ? 7 : -1, 3, { why: "Installs merged changes to the terminal host or the database" })] : []),
    ...(builds ? [
      buildRow("b-test", "network", "kairosd tests", "test", drainQueued() ? 10 : 7, 6, { estimate: "similar", provider: "codex", agent_title: null }),
      buildRow("b-tsc", "workbench", "Tsc -b", "other", drainQueued() ? 16 : 13, 5, { estimate: "none" }),
    ] : []),
  ].map((row, index) => ({ ...row, ahead: index }));

  const scheduleOf = (id) => schedules.get(id) ?? refuse("E_NOT_FOUND", "no schedule with that id");
  const pendingOnly = (row) => { if (row.state !== "pending") refuse("E_INVALID", "only a pending schedule can change"); };
  const touch = (row) => { row.revision += 1; row.updated_at = iso(); };

  return {
    "schedule.list": (body) => {
      const matches = (row) => (body.task_id === undefined || row.task_id === body.task_id) && (body.project_id === undefined || row.project_id === body.project_id);
      const rows = [...schedules.values()].filter(matches).sort((a, b) => Date.parse(a.fire_at) - Date.parse(b.fire_at));
      const limit = body.limit ?? 500;
      return {
        schedules: rows.slice(0, limit).map((row) => ({ ...row })),
        runs: runs.filter(matches).slice(-(body.runs_limit ?? 500)),
        builds: buildRows().filter((row) => (body.task_id === undefined || row.task_id === body.task_id) && (body.project_id === undefined || row.project_id === body.project_id)),
        now: iso(),
        truncated: rows.length > limit,
      };
    },
    "schedule.add": (body) => mutate("schedule.add", body, ["schedule"], () => {
      const input = body.schedule ?? {};
      const row = tasks.get(input.task_id) ?? refuse("E_NOT_FOUND", "no task with that id");
      const created = add({
        ...base("workbench", {}), task_id: row.task_id, task_key: row.key, task_title: row.title, project_id: row.project_id,
        action: input.action ?? "launch", title: input.title ?? "", prompt: input.prompt ?? "", provider: input.provider ?? "claude",
        provider_options: input.provider_options ?? null, fire_at: input.fire_at, repeat_every_ms: input.repeat_every_ms ?? null,
        expires_at: input.expires_at ?? null, target: input.action === "resume" ? target(AGENT.working) : null, created_at: iso(), updated_at: iso(),
      });
      return { schedule: { ...created } };
    }),
    "schedule.retime": (body) => mutate("schedule.retime", body, ["schedule_id", "fire_at", "revision"], () => {
      const row = scheduleOf(body.schedule_id);
      pendingOnly(row);
      if (row.expires_at !== null && Date.parse(body.fire_at) > Date.parse(row.expires_at)) refuse("E_INVALID", "The new fire time is after this resume's latest delivery time.");
      row.fire_at = body.fire_at;
      touch(row);
      return { schedule: { ...row } };
    }),
    "schedule.cancel": (body) => mutate("schedule.cancel", body, ["schedule_id", "revision"], () => {
      const row = scheduleOf(body.schedule_id);
      pendingOnly(row);
      schedules.delete(row.id);
      touch(row);
      return { schedule: { ...row } };
    }),
    "report.schedules": () => ({ schedules: [...reportSchedules.values()].map((row) => ({ ...row })) }),
    "report.list": (body) => {
      const rows = reportRuns.filter((r) => (body.kind === undefined || r.kind === body.kind) && (body.unread_only !== true || r.unread)).slice(0, body.limit ?? 100);
      return { reports: rows.map((r) => ({ ...r })), unread: reportRuns.filter((r) => r.unread).length };
    },
    "report.schedule_set": (body) => mutate("report.schedule_set", body, ["schedule"], () => {
      const input = body.schedule;
      const scope = { type: input.scope?.type ?? "all", id: input.scope?.id ?? null };
      const existing = input.id !== undefined ? reportSchedules.get(input.id)
        : [...reportSchedules.values()].find((r) => r.kind === input.kind && r.scope.type === scope.type && r.scope.id === scope.id);
      const row = existing ?? { id: uuidv7(), kind: input.kind, scope, params: {}, last_run_at: null };
      Object.assign(row, {
        cadence: input.cadence, at_minute: input.at_minute, weekday: input.cadence === "weekly" ? input.weekday ?? 0 : null,
        enabled: input.enabled ?? true, params: input.params ?? row.params,
      });
      row.next_run_at = nextRun(row.at_minute, row.weekday);
      reportSchedules.set(row.id, row);
      return { schedule: { ...row } };
    }),
  };
}
