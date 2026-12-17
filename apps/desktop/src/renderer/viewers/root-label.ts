// The label a viewer puts before a path: which root the file lives in.
import type { FileRoot } from "../workbench/intents.js";

export function rootLabel(root: FileRoot): string {
  switch (root.kind) {
    case "task": return "Task";
    case "project": return "Project";
    case "workspace": return "Workspace";
    case "repository": return "Repository";
    case "dropped": return "Dropped";
  }
}
