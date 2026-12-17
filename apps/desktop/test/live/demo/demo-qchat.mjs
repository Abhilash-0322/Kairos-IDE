// KAI-130 QChat port: the demo daemon's QChat (qchat.*) and the settings it reads (settings.get,
// settings.update), so the rail's QChat tab, the side panel, the task chat, and Settings › Harness
// have something to draw. Same rules as kairosd's qchat service where the page can see them: a
// revision long poll, E_BUSY while a turn runs, at most 24 tabs, the last tab clears instead of
// closing, and a provider change resets model and effort. No agent runs: a send answers with a
// canned reply after `replyMs`. State lives for one page load.
//
// KAI-154: the Orchestrator comes first, as in kairosd: its fixed tab (Watch agents on), a watch turn
// that runs for `watchMs` after load with a live view of what it reads, a Needs-you card, and its
// own model settings and color. Each mode has its own provider, model, and effort.
import { invalid, Refusal, refuse } from "./demo-errors.mjs";

const TABS_MAX = 24;
const PAGE = 40;
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** `now`, `iso`, and `uuidv7` are the daemon's clocks; `tasks` its task map (for task chat keys). */
export function createQChatState({ now, iso, uuidv7, tasks, ids = null, replyMs = 1_500, watchMs = 90_000 }) {
  const settings = {
    "capture.enabled": true, "capture.store_user_prompts": true,
    "placement.enabled": true, "placement.provider": "claude", "placement.model": null, "placement.effort": null,
    "extraction.provider": null, "extraction.model": null, "extraction.effort": null,
    "activity.enabled": true,
    "qchat.provider": "claude", "qchat.model": null, "qchat.effort": null, "qchat.auto_clear_minutes": null,
    "qchat.orchestrator.provider": "claude", "qchat.orchestrator.model": null, "qchat.orchestrator.effort": null,
    "qchat.orchestrator.watch": true, "qchat.orchestrator.quiet": true, "qchat.orchestrator.color": null,
  };
  const ORCHESTRATOR = "orchestrator";
  /** The seeded watch turn's timer must not keep a Node test process alive (a browser timer is a number). */
  const unref = (timer) => { timer?.unref?.(); return timer; };
  const COLOR_DEFAULT = "#bf5af2";
  let revision = now();
  let waiters = [];
  const bump = () => {
    revision = Math.max(revision + 1, now());
    const woken = waiters;
    waiters = [];
    for (const wake of woken) wake();
  };
  const seen = new Set();
  const replayed = (body) => {
    if (typeof body.command_id !== "string") return false;
    if (seen.has(body.command_id)) return true;
    seen.add(body.command_id);
    return false;
  };

  const t0 = now();
  const at = (ms) => new Date(t0 - ms).toISOString();
  const message = (role, text, ago, extra = {}) => ({ message_id: uuidv7(), role, text, at: at(ago), ...extra });
  const conversations = new Map(); // key -> { messages, turn: { provider, started_at, timer } | null }
  const conversation = (key) => {
    let c = conversations.get(key);
    if (c === undefined) { c = { messages: [], turn: null }; conversations.set(key, c); }
    return c;
  };
  const tabs = [
    { id: ORCHESTRATOR, title: "Orchestrator", title_is_automatic: false, mode: "orchestrator" },
    { id: "main", title: "Release order", title_is_automatic: false, mode: "assistant" },
    { id: "b7k2q9", title: "Chat 2", title_is_automatic: true, mode: "assistant" },
  ];
  let active = ORCHESTRATOR;
  const escalations = [];

  const keyOf = (task) => task?.key?.toUpperCase();
  const workbench = [...tasks.values()].find((t) => t.key === "KAI-091");
  const terminal = [...tasks.values()].find((t) => t.key === "KAI-056");
  if (workbench !== undefined) {
    conversation("tab:main").messages.push(
      message("user", "What should go first today? I want the release unblocked.", 9 * 60_000),
      message("agent", [
        "**KAI-056** is the blocker: its agent stopped on an API error and the release waits on it.",
        "",
        "Suggested order:",
        "1. **KAI-056** Terminal: restart the blocked lane, then review.",
        "2. **KAI-091** Workbench: it is pinned and its agent is still working.",
        "3. **KAI-087** Shell: in QA, so it only needs your review.",
        "",
        "Say *move KAI-056 to the top* and I'll run `kairos task move KAI-056 --to top`.",
      ].join("\n"), 8 * 60_000),
      message("user", "Do it, and set KAI-094 to high.", 6 * 60_000),
      message("agent", "Done:\n\n- `kairos task move KAI-056 --to top`\n- `kairos task update KAI-094 --priority high`\n\nKAI-056 now leads Focus.", 5 * 60_000),
    );
    conversation(`task:${keyOf(workbench)}`).messages.push(
      message("user", "Tighten the success criteria before the agent finishes.", 30 * 60_000),
      message("agent", "I rewrote **Success criteria** in `plan.md`:\n\n- [ ] Four panels restore after a restart\n- [ ] 0 idle requests at 30 sessions\n- [ ] Screenshots in `evidence/`", 29 * 60_000),
    );
  }
  if (terminal !== undefined && ids !== null) {
    const blocked = ids.agents.blocked;
    const idle = ids.agents.idle;
    const o = conversation(`project:${terminal.project_id}`);
    conversation(`tab:${ORCHESTRATOR}`).messages.push(
      message("user", "Where does everything stand?", 16 * 60_000),
      message("agent", "One project needs you:\n\n- **KAI-056** waits for your decision on the attach timeout.\n\nI asked its Orchestrator for a release estimate and will post its answer here.", 15 * 60_000),
      message("watch", "The release waits only on KAI-056. With the timeout decision, about one review cycle.", 13 * 60_000, { from: { project_id: terminal.project_id, name: "Kairos" } }),
    );
    o.messages.push(
      message("watch", "1 agent stopped:\n- KAI-091 · Codex agent \"Workbench\" ended its turn", 26 * 60_000),
      message("agent", [
        "KAI-091 · Workbench · ended its turn with step 3 of 5 left · told it to continue with step 4 (plan.md › Steps)",
        "",
        "Logged in `agent-log.md`.",
      ].join("\n"), 25 * 60_000),
      message("watch", "1 agent stopped:\n- KAI-056 · Generic agent \"Attach retry\" asked a question", 19 * 60_000),
      // kairosd keeps a reply's NEEDS-YOU lines as needs_you, not in its text.
      message("agent", "KAI-056 · Attach retry · asked whether to change the attach timeout · escalated: the plan forbids timeout changes and only you can lift that", 18 * 60_000, { needs_you: [{ task_key: "KAI-056", agent_id: idle, reason: "decision", text: "The agent wants to raise the attach timeout to 30 s; the plan says timeouts stay unchanged. Allow it, or keep it?" }] }),
      message("watch", "1 agent stopped:\n- KAI-056 · Codex agent \"Terminal\" stopped on a provider error (usage limit)", 30_000),
    );
    escalations.push({ escalation_id: uuidv7(), project_id: terminal.project_id, task_key: "KAI-056", agent_id: idle, reason: "decision",
      text: "The agent wants to raise the attach timeout to 30 s; the plan says timeouts stay unchanged. Allow it, or keep it?", at: at(18 * 60_000), attention_id: null, source: "orchestrator" });
    o.turn = {
      provider: "claude", started_at: at(25_000), kind: "watch",
      analyzing: [{ task_key: "KAI-056", agent_id: blocked, label: "Codex agent \"Terminal\"", reason: "provider_error" }],
      live: { headline: "Running kairos session list --task KAI-056 --json", lines: [
        { kind: "thinking", text: "The screen names a usage limit that resets at 21:00. Check for a handoff first." },
        { kind: "tool", text: "Read …/tasks/KAI-056/agent-log.md" },
        { kind: "output", text: "20:41 Terminal · attach retry lane 2 · committed 4b1c2e0" },
        { kind: "command", text: "$ kairos workspace inspect --agent " + blocked },
        { kind: "output", text: "branch kairos/kai-056-c04b88d2 · 3 commits ahead of main · clean" },
        { kind: "command", text: "$ kairos session list --task KAI-056 --json" },
      ] },
      timer: unref(setTimeout(() => {
        o.turn = null;
        o.messages.push(message("agent", "KAI-056 · Terminal · Codex usage limit until 21:00 · no handoff yet, so I started a Claude agent on its branch with a full brief and logged it in `agent-log.md`.", 0));
        bump();
      }, watchMs)),
    };
  }
  if (terminal !== undefined) {
    conversation(`task:${keyOf(terminal)}`).messages.push(
      message("user", "Why did the agent stop?", 12 * 60_000),
      message("agent", "Could not run claude: the provider answered 529 (overloaded). Send the message again in a minute.", 11 * 60_000, { failed: true }),
    );
  }

  const ALL_PROJECT = "00000000-0000-7000-8000-000000000000";
  const orchestratorKey = (projectId) => (typeof projectId === "string" && projectId !== ALL_PROJECT ? `project:${projectId}` : `tab:${ORCHESTRATOR}`);
  const projectRows = () => [...conversations].filter(([key]) => key.startsWith("project:")).map(([key, c]) => {
    const id = key.slice("project:".length);
    return { project_id: id, responding: c.turn !== null, escalation_count: escalations.filter((e) => e.project_id === id).length, last_activity_at: lastActivity(c) };
  });
  const scopeOf = (value) => {
    if (typeof value !== "string") invalid("conversation must be tab:<id> or task:<KEY>");
    const tab = /^tab:([A-Za-z0-9_-]{1,32})$/.exec(value);
    if (tab !== null) return { kind: "tab", key: `tab:${tab[1]}`, tab_id: tab[1] };
    const task = /^task:([A-Za-z][A-Za-z0-9]*-[0-9]+)$/i.exec(value);
    if (task !== null) return { kind: "task", key: `task:${task[1].toUpperCase()}`, task_key: task[1].toUpperCase() };
    const project = /^project:([A-Za-z0-9_-]{1,64})$/.exec(value);
    if (project !== null) return { kind: "project", key: orchestratorKey(project[1]) };
    return invalid("conversation must be tab:<id>, project:<id>, or task:<KEY>");
  };
  const requireTab = (scope) => {
    if (scope.kind === "tab" && !tabs.some((t) => t.id === scope.tab_id)) refuse("E_NOT_FOUND", `QChat has no tab ${scope.tab_id}`);
  };
  const lastActivity = (c) => c.messages.at(-1)?.at ?? null;

  const modeOf = (key) => (!key.startsWith("tab:") ? "orchestrator" : (tabs.find((t) => `tab:${t.id}` === key)?.mode ?? "assistant"));
  const modelOf = (mode) => {
    const prefix = mode === "orchestrator" ? "qchat.orchestrator" : "qchat";
    return { provider: settings[`${prefix}.provider`] ?? "claude", model: settings[`${prefix}.model`] ?? null, effort: settings[`${prefix}.effort`] ?? null };
  };

  // KAI-165: what the running orchestrator turns look at, as kairosd derives it: the newest command or
  // tool line that names a UUID (an agent or session) or a task key, merged over the running turns.
  function looking() {
    const ids = new Set();
    const keys = new Set();
    for (const [key, c] of conversations) {
      if (c.turn === null || modeOf(key) !== "orchestrator") continue;
      const lines = [...(c.turn.live?.lines ?? [])].reverse();
      const named = lines.find((l) => (l.kind === "command" || l.kind === "tool") && /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?<![\w-])[A-Z][A-Z0-9]{1,9}-\d{1,6}(?![\w-])/i.test(l.text));
      const from = named ?? (c.turn.analyzing?.length ? { kind: "command", text: c.turn.analyzing.map((a) => `${a.task_key} ${a.agent_id}`).join(" ") } : null);
      if (from === null) continue;
      for (const id of from.text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []) ids.add(id.toLowerCase());
      for (const k of from.text.match(/(?<![\w-])[A-Z][A-Z0-9]{1,9}-\d{1,6}(?![\w-])/g) ?? []) keys.add(k);
    }
    return ids.size === 0 && keys.size === 0 ? null : { ids: [...ids], keys: [...keys] };
  }

  function view(key, before, summary = false) {
    const c = conversation(key);
    const covered = key.startsWith("project:") ? key.slice("project:".length) : null;
    const open = escalations.filter((e) => covered === null || e.project_id === covered);
    const end = before === undefined ? c.messages.length : Math.max(0, Math.min(before, c.messages.length));
    const first = summary ? end : Math.max(0, end - PAGE);
    const mode = modeOf(key);
    const chosen = modelOf(mode);
    const watch = settings["qchat.orchestrator.watch"] === true;
    return {
      revision, ...chosen, mode, modes: { orchestrator: modelOf("orchestrator"), assistant: modelOf("assistant") },
      auto_clear_minutes: settings["qchat.auto_clear_minutes"],
      tabs: tabs.map((t) => {
        const tc = conversation(t.id === ORCHESTRATOR ? orchestratorKey(covered) : `tab:${t.id}`);
        return { tab_id: t.id, title: t.title, title_is_automatic: t.title_is_automatic, mode: t.mode, responding: tc.turn !== null,
          has_user_message: tc.messages.some((m) => m.role === "user"), last_activity_at: lastActivity(tc) };
      }),
      active_tab_id: active,
      orchestrator: {
        watch, quiet: settings["qchat.orchestrator.quiet"] !== false, color: settings["qchat.orchestrator.color"] ?? COLOR_DEFAULT,
        escalations: [...open].reverse(), escalation_count: open.length, projects: projectRows(),
        watching: watch ? [...tasks.values()].filter((t) => t.status !== "done" && (covered === null || t.project_id === covered)).length : null, pending: 0, paused: null, last_watch_at: null,
        looking: looking(),
      },
      conversation: {
        conversation: key, mode, responding: c.turn !== null, turn_provider: c.turn?.provider ?? null, turn_started_at: c.turn?.started_at ?? null,
        turn_kind: c.turn?.kind ?? null, analyzing: c.turn?.analyzing ?? [], live: c.turn === null ? null : (c.turn.live ?? { headline: null, lines: [] }),
        total: c.messages.length, first_index: first, messages: c.messages.slice(first, end),
      },
    };
  }
  const activeKey = (body) => (active === ORCHESTRATOR ? orchestratorKey(body.project_id) : `tab:${active}`);

  function reply(scope, text) {
    const lower = text.toLowerCase();
    if (scope.kind === "task") return `For **${scope.task_key}**: I read its plan and agents. ${lower.includes("criteria") ? "The criteria are tightened in `plan.md`." : "Nothing in the queue changed."}`;
    if (lower.includes("order") || lower.includes("first")) return "Focus order stays: **KAI-056**, **KAI-091**, **KAI-087**. KAI-056 is still the release blocker.";
    return "I checked the queue with `kairos task list`; nothing needed to change.";
  }
  function endTurn(c) {
    if (c.turn === null) return false;
    clearTimeout(c.turn.timer);
    c.turn = null;
    return true;
  }

  return {
    async "qchat.get"(body) {
      const asked = body.conversation === undefined ? null : scopeOf(body.conversation);
      const current = () => (asked === null || (asked.kind === "tab" && !tabs.some((t) => t.id === asked.tab_id)) ? activeKey(body) : asked.key);
      const wait = typeof body.wait_ms === "number" ? body.wait_ms : 0;
      if (body.revision === revision && wait > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => { waiters = waiters.filter((w) => w !== wake); resolve(); }, wait);
          const wake = () => { clearTimeout(timer); resolve(); };
          waiters.push(wake);
        });
      }
      return view(current(), typeof body.before === "number" ? body.before : undefined, body.summary === true);
    },
    async "qchat.send"(body) {
      const scope = scopeOf(body.conversation);
      if (replayed(body)) return view(scope.key);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (text === "") invalid("QChat needs a message");
      requireTab(scope);
      if (scope.kind === "task" && ![...tasks.values()].some((t) => keyOf(t) === scope.task_key)) refuse("E_NOT_FOUND", `no task ${scope.task_key}`);
      const c = conversation(scope.key);
      if (c.turn !== null) throw new Refusal("E_BUSY", "QChat is still answering in this conversation; wait, or press Stop", undefined, true);
      if (scope.kind === "tab") {
        const tab = tabs.find((t) => t.id === scope.tab_id);
        if (tab.title_is_automatic && !c.messages.some((m) => m.role === "user")) {
          tab.title = text.replace(/\s+/g, " ").slice(0, 32);
          tab.title_is_automatic = false;
        }
      }
      c.messages.push({ message_id: uuidv7(), role: "user", text, at: iso() });
      const provider = modelOf(modeOf(scope.key)).provider;
      c.turn = { provider, started_at: iso(), kind: "user", live: { headline: "Preparing the turn", lines: [] }, timer: setTimeout(() => {
        c.turn = null;
        c.messages.push({ message_id: uuidv7(), role: "agent", text: reply(scope, text), at: iso() });
        bump();
      }, replyMs) };
      bump();
      return view(scope.key);
    },
    async "qchat.stop"(body) {
      const scope = scopeOf(body.conversation);
      if (replayed(body)) return view(scope.key);
      requireTab(scope);
      if (endTurn(conversation(scope.key))) bump();
      return view(scope.key);
    },
    async "qchat.clear"(body) {
      const scope = scopeOf(body.conversation);
      if (replayed(body)) return view(scope.key);
      requireTab(scope);
      if (typeof body.escalation_id === "string") { // KAI-154: dismiss one Needs-you card; the transcript stays.
        const index = escalations.findIndex((e) => e.escalation_id === body.escalation_id);
        if (index >= 0) { escalations.splice(index, 1); bump(); }
        return view(scope.key);
      }
      const c = conversation(scope.key);
      endTurn(c);
      c.messages = [];
      bump();
      return view(scope.key);
    },
    async "qchat.tab.create"(body) {
      if (replayed(body)) return view(activeKey(body));
      if (tabs.length >= TABS_MAX) invalid(`QChat keeps at most ${TABS_MAX} tabs; close one first`);
      const id = uuidv7().slice(-8).replace(/-/g, "");
      let n = 1;
      while (tabs.some((t) => t.mode === "assistant" && t.title === `Chat ${n}`)) n += 1;
      tabs.push({ id, title: `Chat ${n}`, title_is_automatic: true, mode: "assistant" });
      active = id;
      bump();
      return view(activeKey(body));
    },
    async "qchat.tab.close"(body) {
      if (replayed(body)) return view(activeKey(body));
      const index = tabs.findIndex((t) => t.id === body.tab_id);
      if (index < 0) refuse("E_NOT_FOUND", `QChat has no tab ${String(body.tab_id).slice(0, 40)}`);
      if (body.tab_id === ORCHESTRATOR) invalid("The orchestrator tab stays open; Clear Chat erases its transcript");
      const c = conversation(`tab:${body.tab_id}`);
      endTurn(c);
      if (tabs.filter((t) => t.mode === "assistant").length === 1) c.messages = [];
      else {
        tabs.splice(index, 1);
        conversations.delete(`tab:${body.tab_id}`);
        if (active === body.tab_id) active = tabs[Math.min(index, tabs.length - 1)].id;
      }
      bump();
      return view(activeKey(body));
    },
    async "qchat.tab.select"(body) {
      if (replayed(body)) return view(activeKey(body));
      if (!tabs.some((t) => t.id === body.tab_id)) refuse("E_NOT_FOUND", `QChat has no tab ${String(body.tab_id).slice(0, 40)}`);
      if (active !== body.tab_id) { active = body.tab_id; bump(); }
      return view(activeKey(body));
    },
    async "settings.get"() {
      return { settings: { ...settings }, malformed: false };
    },
    async "settings.update"(body) {
      const changes = body.changes ?? {};
      const provider = changes["qchat.provider"];
      if (provider !== undefined && provider !== "claude" && provider !== "codex") invalid("qchat.provider must be claude or codex");
      const color = changes["qchat.orchestrator.color"];
      if (color !== undefined && color !== null && !/^#[0-9a-fA-F]{6}$/.test(color)) invalid("qchat.orchestrator.color must be #rrggbb");
      const effort = changes["qchat.effort"];
      if (effort !== undefined && effort !== null && !EFFORTS.has(effort)) invalid("qchat.effort must be low, medium, high, xhigh, or max");
      Object.assign(settings, changes);
      if (provider !== undefined && changes["qchat.model"] === undefined) settings["qchat.model"] = null;
      if (provider !== undefined && changes["qchat.effort"] === undefined) settings["qchat.effort"] = null;
      const orchestratorProvider = changes["qchat.orchestrator.provider"];
      if (orchestratorProvider !== undefined && changes["qchat.orchestrator.model"] === undefined) settings["qchat.orchestrator.model"] = null;
      if (orchestratorProvider !== undefined && changes["qchat.orchestrator.effort"] === undefined) settings["qchat.orchestrator.effort"] = null;
      if (Object.keys(changes).some((k) => k.startsWith("qchat."))) bump();
      return { settings: { ...settings }, malformed: false };
    },
  };
}
