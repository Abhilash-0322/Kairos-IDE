// KAI-240: the notice over a project's, task's or user's data.md that has no room left: how full it
// is, and how many entries Kairos refused since when. kairosd writes the sentence (context.read's
// `full`), so the app and `kairos context read` say the same. It is read when its view is shown, when
// `refresh` changes, and never on a timer. Anything that cannot be read shows nothing: a closed task
// has no readable scope and takes no new entries, and an older kairosd sends no `full`.
import { useEffect, useState } from "react";
import type { KairosBridge } from "../bridge.js";
import { rootKey, type FileRoot } from "../workbench/intents.js";

export const DATA_FILE = "data.md";

/** The scope a data.md root stands for, or null for a root that holds no scoped data. */
export function dataRoot(root: FileRoot, path: string): DataRoot | null {
  return path === DATA_FILE && (root.kind === "project" || root.kind === "task") ? root : null;
}

export type DataRoot = Extract<FileRoot, { kind: "project" | "task" }>;

/** The sentence to show, or null while the file has room. The All project's ID reads the user's data. */
export async function readFullNotice(bridge: KairosBridge, root: DataRoot): Promise<string | null> {
  let target: string;
  if (root.kind === "project") target = root.project_id;
  else {
    // context.read names a task by its key.
    const { task } = await bridge.ksp.call("task.get", { task_id: root.task_id }) as { task?: { key?: unknown } };
    if (typeof task?.key !== "string") return null;
    target = task.key;
  }
  const { full } = await bridge.ksp.call("context.read", { scope: root.kind, target_id: target, kind: "facts" }) as { full?: { text?: unknown } };
  return typeof full?.text === "string" ? full.text : null;
}

export function DataFullText(props: { text: string }) {
  return <div className="viewer-doc-notice data-full-notice" role="status">{props.text}</div>;
}

export function DataFullNotice(props: { bridge: KairosBridge; root: DataRoot; visible?: boolean; refresh?: string | number }) {
  const { bridge, root, visible = true, refresh } = props;
  const key = rootKey(root);
  const { kind } = root;
  const id = root.kind === "project" ? root.project_id : root.task_id;
  const [shown, setShown] = useState<{ key: string; text: string | null } | null>(null);
  useEffect(() => {
    if (!visible) return;
    const run = { live: true };
    readFullNotice(bridge, kind === "project" ? { kind, project_id: id } : { kind, task_id: id })
      .catch(() => null)
      .then((text) => { if (run.live) setShown({ key, text }); });
    return () => { run.live = false; };
    // Not `root` itself: callers rebuild it on every render.
  }, [bridge, kind, id, key, visible, refresh]);
  return shown !== null && shown.key === key && shown.text !== null ? <DataFullText text={shown.text} /> : null;
}
