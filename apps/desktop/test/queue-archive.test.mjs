// KAI-119, outline 3.4 (M16 queue operations): the rail's archive view logic. Archived tasks
// leave Focus and Completed for the Archived tab; reorder keys come from the visible open
// tasks only; task.update sends archived only when it differs from what the card shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { archivedTasks, isArchived, unarchived, visibleTasks } from "../dist/renderer/queue/queue-view.js";
import { orderKeyFor } from "../dist/renderer/queue/order-key.js";
import { changedFields } from "../dist/renderer/queue/task-commands.js";

const t = (task_id, order_key, extra = {}) => ({ task_id, project_id: "p", title: task_id, status: "backlog", order_key, revision: 0, ...extra });

test("archived tasks leave the Focus list and land in Archived, newest change first", () => {
  const open = [t("a", "a0"), t("b", "b0", { archived: true, updated_at: "2026-12-02T10:00:00.000Z" }), t("c", "c0")];
  const closed = [t("d", "d0", { status: "resolved" }), t("e", "e0", { status: "resolved", archived: true, updated_at: "2026-12-02T11:00:00.000Z" })];
  assert.deepEqual(visibleTasks(unarchived(open), "", "queue").map((x) => x.task_id), ["a", "c"]);
  assert.deepEqual(unarchived(closed).map((x) => x.task_id), ["d"]);
  assert.deepEqual(archivedTasks(open, closed, "", "queue").map((x) => x.task_id), ["e", "b"]);
  assert.deepEqual(archivedTasks(open, null, "", "queue").map((x) => x.task_id), ["b"], "before Completed loads, the open list's archived tasks still show");
  assert.deepEqual(archivedTasks(open, closed, "e", "queue").map((x) => x.task_id), ["e"], "search applies");
  assert.equal(isArchived(t("x", "x0")), false, "a task without the field is not archived");
});

test("a move between visible neighbors ignores an archived task between them", () => {
  const all = [t("a", "a"), t("hidden", "b", { archived: true }), t("c", "c"), t("d", "d")];
  const key = orderKeyFor(unarchived(all), "d", { kind: "before", targetId: "c" });
  assert.ok(key > "a" && key < "c", `${key} sits between a and c`);
  assert.equal(orderKeyFor(unarchived(all), "c", { kind: "after", targetId: "a" }), null, "c already follows a once the archived task is hidden");
});

test("task.update sends archived only when it changes", () => {
  assert.deepEqual(changedFields(t("a", "a0"), { archived: true }), { archived: true });
  assert.deepEqual(changedFields(t("a", "a0"), { archived: false }), {}, "a task without the field counts as not archived");
  assert.deepEqual(changedFields(t("a", "a0", { archived: true }), { archived: false }), { archived: false });
});
