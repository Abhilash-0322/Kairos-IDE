// KAI-130: the Kanban board. One column per task status; dragging a card to
// another column changes its status through task.update with the revision
// the user saw (queue/task-commands.ts), so a change made elsewhere is a
// conflict, never overwritten. Cancelling asks first, as the card's Cancel
// task does; a closed task only reopens (kairosd's task rules).
import { useState, type DragEvent } from "react";
import type { KairosBridge } from "../bridge.js";
import type { QueueTask } from "../api/tasks.js";
import type { ListModel } from "../load.js";
import { taskHandle } from "../queue/queue-view.js";
import { runTaskUpdate } from "../queue/task-commands.js";
import { boardMove, type BoardColumn, type BoardStatus } from "./model.js";
import { MapCard, StatusDot } from "./parts.js";

const DRAG_TYPE = "application/x-kairos-board-task";

export function Board(props: {
  bridge: KairosBridge;
  model: ListModel;
  columns: BoardColumn[];
  closedState: "loading" | "ready" | { error: string };
  blocked: ReadonlyMap<string, readonly QueueTask[]>;
  selectedId: string | null;
  now: number;
  stale: boolean;
  onSelect: (task: QueueTask | null) => void;
  onOpen: (task: QueueTask) => void;
  onRetryClosed: () => void;
  onMessage: (text: string | null) => void;
}) {
  const { columns } = props;
  const [dragging, setDragging] = useState<QueueTask | null>(null);
  const [over, setOver] = useState<BoardStatus | null>(null);
  const [confirm, setConfirm] = useState<QueueTask | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const apply = (task: QueueTask, status: BoardStatus, label: string) => {
    setBusy(task.task_id);
    props.onMessage(null);
    void runTaskUpdate(props.bridge, props.model, task, { status }, label).then((outcome) => {
      setBusy(null);
      if (!outcome.ok) props.onMessage(`${taskHandle(task)}: ${outcome.message}`);
    });
  };
  const drop = (status: BoardStatus, taskId: string) => {
    setOver(null);
    setDragging(null);
    const task = columns.flatMap((c) => c.tasks).find((t) => t.task_id === taskId);
    if (task === undefined) return;
    const move = boardMove(task, status);
    if (move.kind === "refused") props.onMessage(move.reason);
    else if (move.kind === "confirm-cancel") setConfirm(task);
    else if (move.kind === "update") apply(task, move.status, move.label);
  };
  const canDrop = (status: BoardStatus) => dragging !== null && boardMove(dragging, status).kind !== "refused";

  return (
    <div className="tm-board-wrap">
      {confirm !== null ? (
        <div className="tm-confirm" role="alertdialog" aria-label="Cancel task">
          <span>Cancel <b>{taskHandle(confirm)}</b> “{confirm.title}”? It moves to Cancelled; reopen it later from that column.</span>
          <button type="button" className="danger" onClick={() => { const t = confirm; setConfirm(null); apply(t, "cancelled", "Cancelling…"); }}>Cancel task</button>
          <button type="button" onClick={() => setConfirm(null)}>Keep</button>
        </div>
      ) : null}
      <div className="tm-board" onClick={() => props.onSelect(null)}>
        {columns.map((column) => {
          const dropOk = canDrop(column.status);
          return (
            <section key={column.status} className={`tm-column status-${column.status}${over === column.status && dropOk ? " drop" : ""}${dragging !== null && !dropOk && dragging.status !== column.status ? " no-drop" : ""}`}
              aria-label={`${column.title}: ${column.tasks.length} tasks`}
              onDragOver={(e: DragEvent<HTMLElement>) => {
                if (!e.dataTransfer.types.includes(DRAG_TYPE) || !dropOk) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (over !== column.status) setOver(column.status);
              }}
              onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o === column.status ? null : o)); }}
              onDrop={(e: DragEvent<HTMLElement>) => {
                if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
                e.preventDefault();
                drop(column.status, e.dataTransfer.getData(DRAG_TYPE));
              }}>
              <header className="tm-column-head">
                <StatusDot status={column.status} />
                <span className="tm-column-title">{column.title}</span>
                <span className="tm-count">{column.closed && props.closedState !== "ready" ? "" : column.tasks.length}</span>
              </header>
              <div className="tm-column-body">
                {column.closed && props.closedState === "loading" ? <div className="tm-empty">Loading…</div>
                  : column.closed && typeof props.closedState === "object" ? <div className="tm-empty">{props.closedState.error} <button type="button" className="fq-link" onClick={props.onRetryClosed}>Retry</button></div>
                  : column.tasks.length === 0 ? <div className="tm-empty">{dragging !== null && dropOk ? "Drop here" : "No tasks"}</div>
                  : column.tasks.map((task) => (
                    <MapCard key={task.task_id} task={task} variant="board" now={props.now}
                      selected={task.task_id === props.selectedId}
                      blockedBy={props.blocked.get(task.task_id) ?? []}
                      draggable={!props.stale && busy !== task.task_id}
                      onSelect={props.onSelect} onOpen={props.onOpen}
                      onDragStart={(t, e) => { e.dataTransfer.setData(DRAG_TYPE, t.task_id); e.dataTransfer.effectAllowed = "move"; setDragging(t); props.onMessage(null); }}
                      onDragEnd={() => { setDragging(null); setOver(null); }} />
                  ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
