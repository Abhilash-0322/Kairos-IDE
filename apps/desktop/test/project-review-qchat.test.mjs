// KAI-298: choosing Project Review (Review showing a project, no task or agent) opens QChat's App
// Assistant in the leftmost panel: the rail opens with the chat over it, even when the user docks QChat
// on the right, and the chat shows its App Assistant once per entry. Back and Hide hold while Project
// Review lasts; leaving it gives the chat back the side and open state it had.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ListModel } from "../dist/renderer/load.js";
import { QueueRail } from "../dist/renderer/queue/QueueRail.js";
import { preferredQChatTab } from "../dist/renderer/qchat/QChatPanel.js";
import { viewPrefs } from "../dist/renderer/shell/view-prefs.js";
import {
  PROJECT_REVIEW_CHAT_IDLE, inProjectReview, projectReviewChatClosed, projectReviewChatStep, qchatShownSide, railForMode, railInMode, railOpened, railToggled,
} from "../dist/renderer/shell/rail-visibility.js";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { FakeBridge, PROJECT, taskView } from "./fake-bridge.mjs";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

/**
 * App.tsx's render-time logic over the workbench snapshot, step by step: the rail state (it follows
 * the mode), QChat's open flag, and the Project Review chat state.
 */
class Shell {
  constructor(preference = "left") {
    this.preference = preference;
    this.rail = railForMode("supervise");
    this.chatOpen = false;
    this.chat = PROJECT_REVIEW_CHAT_IDLE;
  }
  /** One render with the controller's snapshot. */
  render(snapshot) {
    this.rail = railInMode(this.rail, snapshot.mode);
    const step = projectReviewChatStep(this.chat, inProjectReview(snapshot.mode, snapshot.shownProjectId), this.chatOpen);
    this.chat = step.state;
    if (step.openRail) this.rail = railOpened(this.rail, snapshot.mode);
    if (step.chatOpen !== null) this.chatOpen = step.chatOpen;
    return this;
  }
  get side() { return qchatShownSide(this.preference, this.chat); }
  /** The chat shows in the left rail (QueueRail's chatLeft while the rail is visible). */
  get leftChat() { return this.chatOpen && this.side === "left" && this.rail.visible; }
  get rightChat() { return this.chatOpen && this.side === "right"; }
  back() { this.chatOpen = false; this.chat = projectReviewChatClosed(this.chat); }
  hide(mode) { this.rail = railToggled(this.rail, mode); }
}

function controllerSetup() {
  const controller = new WorkbenchController({
    windowId: "main", storage: new MemoryStore(), timers: new FakeTimers(), initialAgentId: null,
    taskForAgent: (id) => ({ a1: "t1" })[id] ?? null, currentProject: () => "p1",
  });
  const surface = new FakeSurface({ groups: true });
  controller.attach(surface);
  return { controller, surface };
}

test("only Review showing a project is Project Review", () => {
  assert.equal(inProjectReview("review", "p1"), true);
  assert.equal(inProjectReview("review", null), false, "a task's or agent's Review");
  assert.equal(inProjectReview("supervise", "p1"), false);
  assert.equal(inProjectReview("prototype", "p1"), false);
});

test("entering Project Review opens the rail with QChat on the left and asks for the App Assistant once", async () => {
  const { controller } = controllerSetup();
  const shell = new Shell("left").render(controller.current);
  assert.equal(shell.rail.visible, true, "Supervise shows the queue");
  assert.equal(shell.leftChat, false);
  controller.setMode("review");
  await settle();
  assert.equal(controller.current.shownProjectId, "p1");
  shell.render(controller.current);
  assert.equal(shell.rail.visible, true, "Review would close the rail; Project Review opens it");
  assert.equal(shell.leftChat, true);
  assert.equal(shell.chat.assistantSeq, 1);
  // Later renders in the same Project Review change nothing.
  shell.render(controller.current).render(controller.current);
  assert.equal(shell.chat.assistantSeq, 1);
});

test("the left override holds even when QChat docks on the right; leaving restores the right dock and closed chat", async () => {
  const { controller } = controllerSetup();
  const shell = new Shell("right").render(controller.current);
  controller.setMode("review");
  await settle();
  shell.render(controller.current);
  assert.equal(shell.side, "left");
  assert.equal(shell.leftChat, true);
  assert.equal(shell.rightChat, false);
  controller.setMode("supervise");
  await settle();
  shell.render(controller.current);
  assert.equal(shell.side, "right", "the preference applies again");
  assert.equal(shell.chatOpen, false, "the chat the entry opened closes with it");
  assert.equal(shell.chat.leftChat, false);
});

test("a chat already open before the entry stays open after leaving", async () => {
  const { controller } = controllerSetup();
  const shell = new Shell("right").render(controller.current);
  shell.chatOpen = true; // Docked on the right in Supervise.
  controller.setMode("review");
  await settle();
  shell.render(controller.current);
  assert.equal(shell.leftChat, true);
  controller.openAgent("a1"); // An agent pick leaves Project Review for the task's Review.
  await settle();
  assert.equal(controller.current.shownProjectId, null);
  shell.render(controller.current);
  assert.equal(shell.rightChat, true, "back on the right, still open");
});

test("Back and Hide hold while Project Review lasts; the next entry opens the chat again", async () => {
  const { controller } = controllerSetup();
  const shell = new Shell("right").render(controller.current);
  controller.setMode("review");
  await settle();
  shell.render(controller.current);
  shell.back();
  shell.render(controller.current).render(controller.current);
  assert.equal(shell.chatOpen, false, "Back holds");
  assert.equal(shell.side, "right", "and the user's dock applies again");
  shell.hide("review");
  shell.render(controller.current);
  assert.equal(shell.rail.visible, false, "Hide holds");
  controller.setMode("supervise");
  await settle();
  shell.render(controller.current);
  controller.setMode("review");
  await settle();
  shell.render(controller.current);
  assert.equal(shell.leftChat, true);
  assert.equal(shell.chat.assistantSeq, 2, "a new entry asks for the App Assistant again");
});

test("picking a task in Project Review leaves it and ends the override", async () => {
  const { controller } = controllerSetup();
  const shell = new Shell("left").render(controller.current);
  controller.setMode("review");
  await settle();
  shell.render(controller.current);
  controller.selectTask("t9", null);
  await settle();
  assert.equal(controller.current.shownTaskId, "t9");
  shell.render(controller.current);
  assert.equal(shell.chat.inReview, false);
  assert.equal(shell.chat.leftChat, false);
  assert.equal(shell.chatOpen, false);
});

test("the App Assistant pick: the last assistant tab shown, else the first, else a new one; nothing when it already shows", () => {
  const tabs = [{ tab_id: "orchestrator", mode: "orchestrator" }, { tab_id: "a", mode: "assistant" }, { tab_id: "b", mode: "assistant" }];
  assert.equal(preferredQChatTab({ mode: "orchestrator", tabs }, "assistant", "b"), "b");
  assert.equal(preferredQChatTab({ mode: "orchestrator", tabs }, "assistant", "gone"), "a");
  assert.equal(preferredQChatTab({ mode: "orchestrator", tabs }, "assistant", null), "a");
  assert.equal(preferredQChatTab({ mode: "orchestrator", tabs: [tabs[0]] }, "assistant", null), "create");
  assert.equal(preferredQChatTab({ mode: "assistant", tabs }, "assistant", null), null);
  assert.equal(preferredQChatTab(null, "assistant", null), null, "not loaded yet");
  assert.equal(preferredQChatTab({ mode: "assistant", tabs }, "orchestrator", null), "orchestrator");
});

test("the rail shows the chat on the left when the app overrides a right dock", async (t) => {
  viewPrefs.update({ qchatSide: "right" });
  t.after(() => viewPrefs.update({ qchatSide: "left" }));
  const bridge = new FakeBridge();
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: [taskView()].map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async () => ({ task: taskView() }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  const model = new ListModel(bridge);
  await model.load();
  const rail = (extra) => renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} }, selectedAgentId: null, qchatOpen: true, onQChatOpen() {}, ...extra }));
  assert.doesNotMatch(rail({}), /Back to the task queue/, "docked right, the rail keeps the queue");
  const left = rail({ qchatSide: "left", qchatPreferMode: "assistant", qchatPreferSeq: 1 });
  assert.match(left, /Back to the task queue/);
  assert.match(left, /Loading QChat…/);
});
