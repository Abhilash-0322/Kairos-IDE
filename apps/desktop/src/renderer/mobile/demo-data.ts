// Demo data for the mobile prototype build (vite.mobile.config.ts) and the
// draft screens. Nothing here reaches a coordinator; every screen that shows
// it says so (MobileShell's demo banner, DraftBanner).
import type { AgentView, AttentionRecord, CompletionView, ProjectView, StatusView, TaskView } from "@kairos/ksp/ksp";
import type { DraftData } from "./draft-sources.js";
import type { Schedule, ScheduleRun } from "../schedule/contract.js";

const minutesAgo = (now: number, minutes: number): string => new Date(now - minutes * 60_000).toISOString();

function status(now: number, state: StatusView["state"], minutes: number, overrides: Partial<StatusView> = {}): StatusView {
  return {
    state, activity: "known", source: "hook", channel: "hook", since: minutesAgo(now, minutes), confirmed_at: minutesAgo(now, Math.min(minutes, 1)),
    stale: false, provider_state: null, corroboration: "corroborated", ended: null, exit_code: null, completion: null, wait_reason: state === "waiting_input" ? "turn_end" : null, ...overrides,
  };
}

export type DemoSnapshot = { projects: ProjectView[]; tasks: TaskView[]; closed: TaskView[]; host: AttentionRecord[] };

export function demoSnapshot(now = Date.now()): DemoSnapshot {
  const project: ProjectView = { project_id: "00000000-0000-4000-8000-000000000001", name: "Kairos" };
  const p = project.project_id;
  const completion: CompletionView = {
    completion_id: "00000000-0000-4000-8000-0000000000c1",
    claimed_outcome: "Sidebar reorder keeps pinned tasks on top; 14/14 sidebar tests pass.",
    validation_artifacts: [{ path: "evidence/sidebar-tests.txt", ok: true }, { path: "evidence/reorder.gif", ok: true }],
    verified: true, failing_rules: [],
  };
  const approval: AttentionRecord = {
    attention_id: "00000000-0000-4000-8000-0000000000a1", kind: "approval", summary: "Run pnpm install for a new devDependency?",
    created_at: minutesAgo(now, 3), resolved_at: null, acknowledged_at: null, scope: "agent",
  };
  const agent = (id: string, task: string, title: string, provider: string, s: StatusView | null, extra: Partial<AgentView> = {}): AgentView => ({
    agent_id: id, task_id: task, provider, provider_session_id: null, runtime: { session_id: `${id.slice(0, 24)}5e${id.slice(26)}`, runtime_epoch: 1 }, status: s,
    ...({ title } as object), ...extra,
  });
  const t1 = "00000000-0000-4000-8000-000000000101";
  const t2 = "00000000-0000-4000-8000-000000000102";
  const t3 = "00000000-0000-4000-8000-000000000103";
  const tasks: TaskView[] = [
    {
      task_id: t1, project_id: p, key: "KAI-097", title: "KAI-097 Mobile interface views", status: "in-progress", order_key: "a0", revision: 4,
      agents: [
        agent("00000000-0000-4000-8000-00000000a101", t1, "Mobile screens", "claude", status(now, "running", 12, { activity: "output_recent" })),
        agent("00000000-0000-4000-8000-00000000a102", t1, "PWA install", "codex", status(now, "waiting_approval", 3), { attention: [approval] }),
      ],
    },
    {
      task_id: t2, project_id: p, key: "KAI-094", title: "KAI-094 Tailscale remote access", status: "qa", order_key: "a1", revision: 9,
      agents: [agent("00000000-0000-4000-8000-00000000a201", t2, "Gateway filters", "codex",
        status(now, "completed", 40, { completion: { completion_id: completion.completion_id, verified: true } }), { latest_completion: completion })],
    },
    {
      task_id: t3, project_id: p, key: "KAI-088", title: "KAI-088 Workspace cleanup", status: "backlog", order_key: "a2", revision: 2,
      agents: [agent("00000000-0000-4000-8000-00000000a301", t3, "Remote branch delete", "claude", status(now, "sleeping", 300, { stale: true }))],
    },
  ];
  const closed: TaskView[] = [{ task_id: "00000000-0000-4000-8000-000000000104", project_id: p, title: "KAI-073 Tauri shell switch", status: "resolved", order_key: "a3", revision: 12 }];
  return { projects: [project], tasks, closed, host: [] };
}

const PLAN_MD = `# KAI-097 Mobile interface views

**What:** mobile-style screens for each Kairos viewer.

**Why:** the phone companion reuses the desktop web UI, so both surfaces must change together.

## Success criteria

- Every desktop viewer has a mobile screen in the parity map.
- A test fails when a desktop view lacks its mobile counterpart.
- The prototype opens from the iPhone home screen.

## Progress

- [x] Layout switch and mobile shell
- [x] Draft screens with demo data
- [ ] Wire draft screens to KSP once M17-M19 land
`;

const CANVAS_HTML = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
body{font:15px -apple-system,sans-serif;margin:0;background:#f6f6f8;color:#1c1c1e}
header{padding:14px 16px;background:#fff;border-bottom:1px solid #ddd;font-weight:600}
.card{margin:12px 16px;padding:14px;background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.pill{display:inline-block;padding:2px 8px;border-radius:10px;background:#e8f0fe;color:#1a56db;font-size:12px}
button{margin-top:10px;width:100%;padding:10px;border:0;border-radius:10px;background:#1a56db;color:#fff;font:inherit}
</style></head><body><header>Approvals</header>
<div class="card"><span class="pill">waiting approval</span><p>PWA install wants to run <code>pnpm install</code>.</p><button>Approve</button></div>
<div class="card"><span class="pill">completed</span><p>Gateway filters: 14/14 tests pass.</p></div>
</body></html>`;

export function demoDrafts(now = Date.now()): DraftData {
  const src = (name: string, children: DraftData["files"][]) => ({ name, path: name, kind: "dir" as const, children });
  return {
    taskTitle: "KAI-097 Mobile interface views",
    files: {
      name: "Kairos", path: "", kind: "dir", children: [
        src("apps", [
          { name: "desktop", path: "apps/desktop", kind: "dir", children: [
            { name: "src", path: "apps/desktop/src", kind: "dir", children: [
              { name: "renderer", path: "apps/desktop/src/renderer", kind: "dir", children: [
                { name: "App.tsx", path: "apps/desktop/src/renderer/App.tsx", kind: "file", sizeBytes: 4_812 },
                { name: "layout.ts", path: "apps/desktop/src/renderer/layout.ts", kind: "file", sizeBytes: 1_020 },
              ] },
            ] },
          ] },
        ]),
        { name: "plan.md", path: "plan.md", kind: "file", sizeBytes: 18_400 },
        { name: "package.json", path: "package.json", kind: "file", sizeBytes: 2_310 },
      ],
    },
    fileContents: {
      "apps/desktop/src/renderer/layout.ts": {
        path: "apps/desktop/src/renderer/layout.ts", language: "TypeScript", revision: "4f2c9e1", sizeBytes: 1_020, dirtyDraft: false,
        text: `export type Layout = "desktop" | "mobile";\n\nexport const MOBILE_QUERY = "(max-width: 760px) and (pointer: coarse)";\n\nexport function chooseLayout(win = globalThis.window): Layout {\n  const forced = new URLSearchParams(win.location.search).get("layout");\n  if (forced === "mobile" || forced === "desktop") return forced;\n  return win.matchMedia(MOBILE_QUERY).matches ? "mobile" : "desktop";\n}\n`,
      },
      "apps/desktop/src/renderer/App.tsx": {
        path: "apps/desktop/src/renderer/App.tsx", language: "TSX", revision: "4f2c9e1", sizeBytes: 4_812, dirtyDraft: true,
        text: `// The 1.9a shell: the M16 sidebar beside one M15 agent pane.\nexport function App(props) {\n  const layout = chooseLayout();\n  return layout === "mobile" ? <MobileShell {...props} /> : <Workbench {...props} />;\n}\n`,
      },
      "package.json": {
        path: "package.json", language: "JSON", revision: "26e4dd7", sizeBytes: 2_310, dirtyDraft: false,
        text: `{\n  "name": "kairos",\n  "private": true,\n  "packageManager": "pnpm@11.28.9"\n}\n`,
      },
      "plan.md": { path: "plan.md", language: "Markdown", revision: "26e4dd7", sizeBytes: 18_400, dirtyDraft: false, text: PLAN_MD },
    },
    plans: [{ title: "Task plan", path: "tasks/KAI-097/plan.md", markdown: PLAN_MD }],
    evidence: [
      { label: "Task data", path: "tasks/KAI-097/data.md", kind: "data", sizeBytes: 312 },
      { label: "Parity test output", path: "evidence/mobile-parity.txt", kind: "file", sizeBytes: 1_904, sha256: "9b1e…42af" },
      { label: "iPhone screenshot", path: "evidence/iphone-home.png", kind: "file", sizeBytes: 482_113, sha256: "c07d…11e0" },
      { label: "Stale fixture", path: "evidence/old-run.json", kind: "file", sizeBytes: 9_204, sha256: "77aa…0b3c", hashMismatch: true },
      { label: "Master plan M12", path: "docs/technical-design-master-plan.md#m12", kind: "link" },
    ],
    library: {
      project: { project_id: "demo-project-kairos", name: "Kairos" },
      task: { task_id: "demo-task-097", key: "KAI-097", title: "Mobile parity" },
      modules: ["m18"],
      design_docs: [{ module_id: "m18", name: "Plan, evidence, and artifact viewers", path: "/Users/demo/Kairos/docs/modules/m18-viewers.md", location: "repository", relative_path: "docs/modules/m18-viewers.md" }],
      artifacts: [
        { id: "demo-art-1", project_id: "demo-project-kairos", module_id: null, origin_task_id: null, workspace_id: null, kind: "document", relative_path: "design.md", hash: "5c0e9b11d4a7e2f08c3b6a19d2e47f50a1b3c5d7e9f00112233445566778899a", size: 4_210, media_type: "text/markdown", retention_class: "pinned", redaction: "clean", producer_kind: "agent", producer_id: "demo-agent-1", label: "Mobile shell design", doc_role: "architecture", supersedes: null, created_at: "2026-11-20T10:00:00.000Z", head: true, verification: "ok" },
        { id: "demo-art-2", project_id: "demo-project-kairos", module_id: "m18", origin_task_id: "demo-task-097", workspace_id: null, kind: "prototype", relative_path: "mockups/approvals.html", hash: "a07d11e0c9b8a7f6e5d4c3b2a1908f7e6d5c4b3a29180706f5e4d3c2b1a09f8e", size: 12_904, media_type: "text/html", retention_class: "task", redaction: "clean", producer_kind: "agent", producer_id: "demo-agent-1", label: "Approvals card", doc_role: null, supersedes: null, created_at: "2026-11-21T09:30:00.000Z", head: true, verification: "ok" },
        { id: "demo-art-3", project_id: "demo-project-kairos", module_id: "m18", origin_task_id: "demo-task-097", workspace_id: null, kind: "evidence", relative_path: "runs/old-run.json", hash: "77aa0b3c11223344556677889900aabbccddeeff00112233445566778899aabb", size: 9_204, media_type: "application/json", retention_class: "task", redaction: "clean", producer_kind: "agent", producer_id: "demo-agent-1", label: "Stale fixture", doc_role: null, supersedes: null, created_at: "2026-11-19T08:00:00.000Z", head: true, verification: "mismatch" },
      ],
      links: [
        { id: "demo-link-1", project_id: "demo-project-kairos", module_id: null, origin_task_id: "demo-task-097", target_kind: "url", target: "https://example.com/pull/97", label: "Pull request", link_type: "pull_request", position: 1, created_at: "2026-11-21T10:00:00.000Z", removed_at: null },
      ],
    },
    canvases: [
      { key: "approvals-card", title: "Approvals card", path: "tasks/KAI-097/canvas/approvals.html", state: "awaiting", updatedAt: minutesAgo(now, 6), html: CANVAS_HTML },
    ],
  };
}

/**
 * KAI-128: the phone Schedule screen's demo answer to schedule.list: a launch tonight, a repeating
 * launch, an existing-agent resume tomorrow, and two runs from today. Times follow `now`.
 */
export function demoSchedules(now = Date.now()): { schedules: Schedule[]; runs: ScheduleRun[]; now: string; truncated: boolean } {
  const p = "00000000-0000-4000-8000-000000000001";
  const at = (minutes: number): string => new Date(now + minutes * 60_000).toISOString();
  const base = (id: string, taskId: string, key: string, taskTitle: string): Omit<Schedule, "action" | "title" | "prompt" | "fire_at" | "repeat_every_ms" | "provider" | "provider_options" | "expires_at" | "target"> => ({
    id, task_id: taskId, task_key: key, task_title: taskTitle, project_id: p, prompt_truncated: false, state: "pending",
    last_fired_at: null, claimed_at: null, finished_at: null, outcome_detail: null, created_at: at(-60), updated_at: at(-60), revision: 1,
  });
  const schedules: Schedule[] = [
    { ...base("00000000-0000-4000-8000-0000000005a1", "00000000-0000-4000-8000-000000000103", "KAI-088", "Workspace cleanup"), action: "launch", title: "Workspace cleanup",
      prompt: "Continue KAI-088: delete merged remote branches older than 14 days and log each one.", fire_at: at(150), repeat_every_ms: null, provider: "claude", provider_options: { argv: [] }, expires_at: null, target: null },
    { ...base("00000000-0000-4000-8000-0000000005a2", "00000000-0000-4000-8000-000000000102", "KAI-094", "Tailscale remote access"), action: "launch", title: "Nightly gateway check",
      prompt: "Run the gateway filter tests and report any failure on KAI-094.", fire_at: at(300), repeat_every_ms: 86_400_000, provider: "codex", provider_options: { argv: [] }, expires_at: null, target: null },
    { ...base("00000000-0000-4000-8000-0000000005a3", "00000000-0000-4000-8000-000000000101", "KAI-097", "Mobile interface views"), action: "resume", title: "Check the PWA install",
      prompt: "The phone build is installed now; verify the home-screen launch and post the screenshot.", fire_at: at(1_000), repeat_every_ms: null, provider: "codex", provider_options: null, expires_at: at(1_120),
      target: { agent_id: "00000000-0000-4000-8000-00000000a102", agent_title: "PWA install", session_id: "00000000-0000-4000-8000-00000000a5e2", runtime_epoch: 1, provider_session_id: "019a7c4e-demo", workspace_path: null } },
  ];
  const runs: ScheduleRun[] = [
    { id: "00000000-0000-4000-8000-0000000005b1", schedule_id: null, action: "launch", kind: "timer", title: "Sidebar reorder tests", detail: "Launched the Claude agent for KAI-097.",
      task_id: "00000000-0000-4000-8000-000000000101", task_key: "KAI-097", project_id: p, agent_id: null, scheduled_at: at(-90), recorded_at: at(-90), outcome: "completed" },
    { id: "00000000-0000-4000-8000-0000000005b2", schedule_id: null, action: "resume", kind: "timer", title: "Ping the gateway agent", detail: "Prompt was not sent: the agent's session is not live.",
      task_id: "00000000-0000-4000-8000-000000000102", task_key: "KAI-094", project_id: p, agent_id: "00000000-0000-4000-8000-00000000a201", scheduled_at: at(-30), recorded_at: at(-30), outcome: "failed" },
  ];
  return { schedules, runs, now: new Date(now).toISOString(), truncated: false };
}

const DEMO_REPORT = `# Night run report

**Mode:** dry run · **Queue:** 14 open pull requests

| Outcome | Count |
|---|---|
| Ready to merge | 3 |
| Needs changes | 6 |
| Held for a maintainer | 5 |

## Next
- Flip \`mode\` to \`live\` after reviewing this report.
`;

/**
 * KAI-156 lane D: the Outputs segment's demo answer to file.outputs.list and file.outputs.read, a
 * night run's report, its ledger, and a CSV in a dated subfolder. Times follow `now`.
 */
export function demoOutputs(now = Date.now()): { listing: { exists: boolean; entries: { path: string; name: string; size: number; mtime_ms: number }[]; truncated: boolean }; texts: Record<string, string> } {
  const texts: Record<string, string> = {
    "REPORT.md": DEMO_REPORT,
    "LEDGER.md": "# Ledger\n\n- #812 ready to merge\n- #815 needs changes: failing lint\n",
    "runs/2026-12-07/prs.csv": "number,outcome\n812,ready\n815,changes\n",
  };
  const minutes = { "REPORT.md": 120, "LEDGER.md": 125, "runs/2026-12-07/prs.csv": 126 } as const;
  const entries = (Object.keys(texts) as (keyof typeof minutes)[]).map((path) => ({
    path, name: path.split("/").at(-1)!, size: new TextEncoder().encode(texts[path]!).length, mtime_ms: Math.floor(now - minutes[path] * 60_000),
  }));
  return { listing: { exists: true, entries, truncated: false }, texts };
}

/**
 * KAI-186: the Review tab's demo answer to file.diff: every demo agent shows the same two changed
 * files (a list without a path, one file's base and work texts with one).
 */
export function demoDiffs(): { list: Record<string, unknown>; files: Record<string, { base_text: string | null; work_text: string | null }> } {
  const base = "export type Layout = \"desktop\" | \"mobile\";\n\nexport function chooseLayout(win = globalThis.window): Layout {\n  return win.matchMedia(MOBILE_QUERY).matches ? \"mobile\" : \"desktop\";\n}\n";
  const work = "export type Layout = \"desktop\" | \"mobile\";\n\nexport const MOBILE_QUERY = \"(max-width: 760px) and (pointer: coarse)\";\n\nexport function chooseLayout(win = globalThis.window): Layout {\n  const forced = new URLSearchParams(win.location.search).get(\"layout\");\n  if (forced === \"mobile\" || forced === \"desktop\") return forced;\n  return win.matchMedia(MOBILE_QUERY).matches ? \"mobile\" : \"desktop\";\n}\n";
  const test = "import { test } from \"node:test\";\n\ntest(\"narrow touch screens get mobile\", () => {\n  assert.equal(chooseLayout(win(\"\", true)), \"mobile\");\n});\n";
  return {
    list: {
      base_oid: "4f1c2a9d0b7e6c5a4f3e2d1c0b9a8f7e6d5c4b3a", head_oid: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b", truncated: false,
      files: [
        { path: "apps/desktop/src/renderer/layout.ts", old_path: null, status: "modified", additions: 4, deletions: 0, binary: false, state: "uncommitted" },
        { path: "apps/desktop/test/layout.test.mjs", old_path: null, status: "added", additions: 5, deletions: 0, binary: false, state: "committed" },
      ],
    },
    files: {
      "apps/desktop/src/renderer/layout.ts": { base_text: base, work_text: work },
      "apps/desktop/test/layout.test.mjs": { base_text: null, work_text: test },
    },
  };
}

/** KAI-186: the session grid's demo Orchestrator chat for any task key (a qchat.get answer). */
export function demoTaskChat(key: string, now = Date.now()): Record<string, unknown> {
  const at = (minutes: number) => minutesAgo(now, minutes);
  return {
    revision: 3, provider: "claude", model: null, effort: null, auto_clear_minutes: null, mode: "orchestrator",
    tabs: [{ tab_id: "orchestrator", title: "Orchestrator", title_is_automatic: false, mode: "orchestrator", responding: false, has_user_message: true, last_activity_at: at(4) }],
    active_tab_id: "orchestrator",
    orchestrator: { watch: true, quiet: true, color: "#bf5af2", escalations: [], escalation_count: 0, watching: 2, pending: 0, paused: null, last_watch_at: at(4), looking: null },
    conversation: {
      conversation: `task:${key}`, mode: "orchestrator", responding: false, turn_provider: null, turn_started_at: null, turn_kind: null, analyzing: [], live: null,
      total: 3, first_index: 0,
      messages: [
        { message_id: "demo-m1", role: "user", text: "Keep both agents going until the phone screens pass their tests.", at: at(30) },
        { message_id: "demo-m2", role: "watch", text: "PWA install stopped: waiting for approval.", at: at(6) },
        { message_id: "demo-m3", role: "agent", text: "**PWA install** asks to add a devDependency. That needs your call; Mobile screens is still running its tests.", at: at(4) },
      ],
    },
  };
}
