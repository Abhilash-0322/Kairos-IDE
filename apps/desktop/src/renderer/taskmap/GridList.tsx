// KAI-130: the grid list. Every task as a card in a responsive grid that
// fills the pane, in sections by status (working order: In progress, QA,
// Backlog, then Resolved and Cancelled when completed tasks are shown).
import type { QueueTask } from "../api/tasks.js";
import type { GridGroup } from "./model.js";
import { MapCard, StatusDot } from "./parts.js";

export function GridList(props: {
  groups: GridGroup[];
  blocked: ReadonlyMap<string, readonly QueueTask[]>;
  selectedId: string | null;
  now: number;
  closedNote: string | null;
  onSelect: (task: QueueTask | null) => void;
  onOpen: (task: QueueTask) => void;
}) {
  return (
    <div className="tm-grid-scroll" onClick={() => props.onSelect(null)}>
      {props.groups.map((group) => (
        <section key={group.status} className="tm-grid-group" aria-label={`${group.title}: ${group.tasks.length} tasks`}>
          <h3><StatusDot status={group.status} />{group.title} <span className="tm-count">{group.tasks.length}</span></h3>
          <div className="tm-grid">
            {group.tasks.map((task) => (
              <MapCard key={task.task_id} task={task} variant="grid" now={props.now} selected={task.task_id === props.selectedId}
                blockedBy={props.blocked.get(task.task_id) ?? []} onSelect={props.onSelect} onOpen={props.onOpen} />
            ))}
          </div>
        </section>
      ))}
      {props.closedNote !== null ? <div className="tm-empty tm-grid-note">{props.closedNote}</div> : null}
    </div>
  );
}
