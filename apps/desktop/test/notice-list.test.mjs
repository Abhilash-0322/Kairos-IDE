// KAI-156: kairos notify notices on the task card (Mac and phone) and a clicked notice banner.
// openNotices lists the task's open notices once each (task-scoped and the agents'), oldest
// first; NoticeList renders title, body, sender, the attached file's Open button, and Dismiss;
// noticeTarget resolves a banner click to the attached file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NoticeList, markTaskNoticesViewed, openNotices } from "../dist/renderer/queue/NoticeList.js";
import { TaskCard } from "../dist/renderer/queue/TaskCard.js";
import { viewPrefs } from "../dist/renderer/shell/view-prefs.js";
import { ListModel } from "../dist/renderer/load.js";
import { noticeTarget } from "../dist/renderer/notifications/os-notifier.js";
import { FakeBridge, agentView, taskView } from "./fake-bridge.mjs";

const file = { name: "REPORT.md", path: "notices/0193a6f0-7c1e-7d2a-9b3c-4d5e6f708198/REPORT.md", bytes: 42, sha256: "b".repeat(64), source_path: "/x/REPORT.md" };
const notice = (id, overrides = {}) => ({
  attention_id: id, scope: "task", agent_id: null, task_id: "t1", kind: "requested", reason: "notify", summary: "s",
  raised_at: "2026-12-07T07:30:00.000Z", updated_at: "2026-12-07T07:30:00.000Z", acknowledged_at: null, resolved_at: null,
  notice: { title: `Title ${id}`, body: "3 merged, 1 held.", file }, ...overrides,
});
const noop = { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} };

test("openNotices: open notices once each, oldest first; not other requests, resolved notices, or old records without a notice", () => {
  const agentNotice = notice("n2", { scope: "agent", agent_id: "a1", raised_at: "2026-12-07T07:00:00.000Z" });
  const task = taskView({
    attention: [notice("n1"), agentNotice, notice("n3", { resolved_at: "2026-12-07T08:00:00.000Z" }), notice("n4", { reason: "other" }), { ...notice("n5"), notice: undefined }],
    agents: [agentView({ title: "Reviewer", attention: [agentNotice] })],
  });
  const items = openNotices(task);
  assert.deepEqual(items.map((i) => i.record.attention_id), ["n2", "n1"]);
  assert.deepEqual(items.map((i) => i.from), ["Reviewer", null]);
});

test("NoticeList renders title, body, sender, Open for the file, and Dismiss; nothing without notices", () => {
  const bridge = new FakeBridge();
  const task = taskView({ attention: [notice("n1", { scope: "agent", agent_id: "a1" })], agents: [agentView()] });
  const html = renderToStaticMarkup(createElement(NoticeList, { bridge, task, intents: noop }));
  assert.match(html, /Title n1/);
  assert.match(html, /3 merged, 1 held\./);
  assert.match(html, /codex · /, "the sender, joined by joinDisplayParts");
  assert.match(html, />Open REPORT\.md</);
  // KAI-231: the attached file is a colored pill with a document icon; Dismiss stays a plain link.
  assert.match(html, /<button type="button" class="fq-notice-file-pill"[^>]*><svg class="fq-icon"[^>]*>.*?<\/svg><span>Open REPORT\.md<\/span><\/button>/);
  assert.match(html, /<button type="button" class="fq-link">Dismiss</);
  assert.match(html, />Dismiss</);
  assert.equal(renderToStaticMarkup(createElement(NoticeList, { bridge, task: taskView(), intents: noop })), "");
});

test("KAI-231: a notice without a file has no pill", () => {
  const task = taskView({ attention: [notice("n1", { notice: { title: "T", body: "b", file: null } })] });
  const html = renderToStaticMarkup(createElement(NoticeList, { bridge: new FakeBridge(), task, intents: noop }));
  assert.match(html, />Dismiss</);
  assert.ok(!html.includes("fq-notice-file-pill"));
});

test("a clicked notice banner opens its attached file; a notice without a file or another record falls through", async () => {
  const bridge = new FakeBridge();
  bridge.on("task.get", () => ({ task: taskView({ project_id: "p9", attention: [notice("n1"), notice("n2", { notice: { title: "T", body: "", file: null } })] }) }));
  assert.deepEqual(await noticeTarget(bridge, "n1", "t1"), { projectId: "p9", taskId: "t1", path: file.path, name: "REPORT.md" });
  assert.equal(await noticeTarget(bridge, "n2", "t1"), null);
  assert.equal(await noticeTarget(bridge, "other", "t1"), null);
  assert.equal(await noticeTarget(bridge, "n1", null), null);
});

test("KAI-231: markTaskNoticesViewed sends attention.notice_view once per unseen notice and retries on error", async () => {
  const calls = [];
  let failOnce = true;
  const bridge = {
    ksp: {
      call(type, body) {
        calls.push({ type, body });
        if (failOnce) {
          failOnce = false;
          return Promise.reject(new Error("transient"));
        }
        return Promise.resolve({ updated_count: 1 });
      },
    },
  };
  const seen = new Set();
  const task = taskView({ task_id: "t-view", attention: [notice("nv1", { task_id: "t-view" })] });
  markTaskNoticesViewed(bridge, task, seen);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.length, 1);
  assert.equal(seen.has("nv1"), false, "rejected call allows retry");

  markTaskNoticesViewed(bridge, task, seen);
  markTaskNoticesViewed(bridge, task, seen);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].type, "attention.notice_view");
  assert.equal(calls[1].body.task_id, "t-view");
  assert.equal(seen.has("nv1"), true);

  const alreadyViewed = taskView({
    task_id: "t-view",
    attention: [notice("nv2", { task_id: "t-view", notice: { title: "T", body: "", file: null, viewed_at: "2026-12-16T00:00:00.000Z" } })],
  });
  markTaskNoticesViewed(bridge, alreadyViewed, new Set());
  assert.equal(calls.length, 2, "already-viewed notice makes no IPC call");
});

test("KAI-231: Settings › Appearance › Task notifications off hides a card's notices and their mark", (t) => {
  t.after(() => viewPrefs.update({ taskNotices: true }));
  const bridge = new FakeBridge();
  const card = () => renderToStaticMarkup(createElement(TaskCard, { bridge, model: new ListModel(bridge), task: taskView({ attention: [notice("n1")], agents: [] }), intents: noop, selectedAgentId: null, stale: false }));
  assert.match(card(), /Title n1/);
  assert.match(card(), /needs-attention/);
  viewPrefs.update({ taskNotices: false });
  assert.doesNotMatch(card(), /Title n1|needs-attention/);
});
