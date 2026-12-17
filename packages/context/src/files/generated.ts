// Generated context files (M6 section 8: `context.json`, `dashboard.json`). Each is a pure
// function of its inputs, so regeneration is byte-identical and can be compared by hash.
// No clock and no randomness: a file that changed on disk was changed by someone else.

export const GENERATED_SCHEMA_VERSION = 1;

export interface GeneratedTask {
  taskId: string;
  projectId: string;
  title?: string;
}

export function renderContextJson(task: GeneratedTask): string {
  return `${JSON.stringify(
    {
      schema_version: GENERATED_SCHEMA_VERSION,
      task_id: task.taskId,
      project_id: task.projectId,
      title: task.title ?? null,
    },
    null,
    2,
  )}\n`;
}

export function renderDashboardJson(projectId: string, tasks: GeneratedTask[]): string {
  return `${JSON.stringify(
    {
      schema_version: GENERATED_SCHEMA_VERSION,
      project_id: projectId,
      tasks: tasks.map((task) => task.taskId).sort(),
    },
    null,
    2,
  )}\n`;
}
