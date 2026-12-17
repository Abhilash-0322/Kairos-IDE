// KAI-105 (the maintainer 2026-11-30): an idle agent no longer reads as one that asked a question.
//   - The AgentRow pill, sidebar, and Supervise tiles render waiting_input as "idle" or "question"
//     through the shared formatter; waiting_approval reads "needs approval".
//   - statusTone gives an idle agent the idle tone; a question, an approval, or a block needs you
//     (KAI-127 renamed the waiting tone needs-you, orange).
//   - The status marker splits "Waiting for my input" into Idle and Asked me a question. Both record
//     waiting_input; the chosen reason rides in the note as a tag.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formatStatus } from "@kairos/domain/format-status";
import { statusTone } from "../dist/renderer/queue/AgentRow.js";
import { MARKER_NOTE_MAX, MARKER_OPTIONS, StatusMarkerPopover, isShownOption, markerNote } from "../dist/renderer/StatusMarker.js";
import { statusView } from "./fake-bridge.mjs";

const NOW = Date.parse("2026-11-21T00:01:00.000Z");
const idle = statusView({ state: "waiting_input", wait_reason: "turn_end" });
const question = statusView({ state: "waiting_input", wait_reason: "question" });
const approval = statusView({ state: "waiting_approval" });

test("the shared status text says idle, question, or needs approval", () => {
  assert.match(formatStatus(idle, NOW), /^idle · hook · /);
  assert.match(formatStatus(question, NOW), /^question · hook · /);
  assert.match(formatStatus(approval, NOW), /^needs approval · hook · /);
});

test("statusTone: idle does not need you; question, approval, and blocked do", () => {
  assert.equal(statusTone(idle), "idle");
  assert.equal(statusTone(question), "needs-you");
  assert.equal(statusTone(approval), "needs-you");
  assert.equal(statusTone(statusView({ state: "blocked" })), "needs-you");
  assert.equal(statusTone({ ...idle, stale: true }), "stale");
  // A view from an older daemon carries no reason: idle in text (the formatter), idle in tone.
  assert.equal(statusTone({ ...idle, wait_reason: null }), "idle");
});

test("the marker offers Idle and Asked me a question, both recording waiting_input", () => {
  const labels = MARKER_OPTIONS.map((o) => o.label);
  assert.ok(!labels.includes("Waiting for my input"));
  const idleOption = MARKER_OPTIONS.find((o) => o.label === "Idle, ready for my next prompt");
  const questionOption = MARKER_OPTIONS.find((o) => o.label === "Asked me a question");
  assert.deepEqual([idleOption.correct, idleOption.reason], ["waiting_input", "turn_end"]);
  assert.deepEqual([questionOption.correct, questionOption.reason], ["waiting_input", "question"]);
  assert.equal(new Set(MARKER_OPTIONS.map((o) => o.id)).size, MARKER_OPTIONS.length, "option ids are unique");
});

test("the marker's shown option matches state and wait reason", () => {
  const idleOption = MARKER_OPTIONS.find((o) => o.id === "idle");
  const questionOption = MARKER_OPTIONS.find((o) => o.id === "question");
  assert.equal(isShownOption(idleOption, idle), true);
  assert.equal(isShownOption(questionOption, idle), false);
  assert.equal(isShownOption(questionOption, question), true);
  assert.equal(isShownOption(MARKER_OPTIONS.find((o) => o.id === "waiting_approval"), approval), true);
  const html = renderToStaticMarkup(createElement(StatusMarkerPopover, { bridge: null, agentId: "a", surface: "sidebar", shown: question, onClose: () => {} }));
  assert.match(html, /Asked me a question \(shown\)/);
  assert.doesNotMatch(html, /Idle, ready for my next prompt \(shown\)/);
});

test("the marker note carries the chosen reason as a tag, within 280 characters", () => {
  const idleOption = MARKER_OPTIONS.find((o) => o.id === "idle");
  const running = MARKER_OPTIONS.find((o) => o.id === "running");
  assert.equal(markerNote(idleOption, ""), "[wait_reason=turn_end]");
  assert.equal(markerNote(idleOption, "it finished"), "[wait_reason=turn_end] it finished");
  assert.equal(markerNote(MARKER_OPTIONS.find((o) => o.id === "question"), "  "), "[wait_reason=question]");
  assert.equal(markerNote(running, ""), null);
  assert.equal(markerNote(running, "busy"), "busy");
  assert.equal(Array.from(markerNote(idleOption, "x".repeat(400))).length, MARKER_NOTE_MAX);
});
