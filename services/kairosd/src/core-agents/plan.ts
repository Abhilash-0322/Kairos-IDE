// A new task's plan.md (KAI-104), written once when the task placement agent names a task that
// was just created. It follows the Focus Queue task plan shape a returning reader expects: What,
// Why, How in one sentence each, then success criteria, progress, and links to the task's other
// files. Written through M6's locked write (@kairos/context fillTaskPlan) when plan.md is absent or
// still the unedited seed M6 wrote at task creation; an edited plan is never rewritten.
import { oneLine } from "./model-call.js";

export const NOT_RECORDED = "Not recorded yet.";

export interface PlanInput {
  key: string;
  title: string;
  what: string | null;
  why: string | null;
  how: string | null;
}

/** The plan's text. Each sentence is one line, so the model or a typed title can never add a heading. */
export function renderTaskPlan(input: PlanInput): string {
  const line = (value: string | null) => (value === null || value.trim() === "" ? NOT_RECORDED : oneLine(value, 300));
  return [
    `# ${input.key}: ${oneLine(input.title, 80) || "Untitled task"}`,
    "",
    `- **What:** ${line(input.what)}`,
    `- **Why:** ${line(input.why)}`,
    `- **How:** ${line(input.how)}`,
    "",
    "## Success criteria",
    "",
    NOT_RECORDED,
    "",
    "## Progress",
    "",
    "## Context",
    "",
    "- [Agent log](agent-log.md): decisions, research, and verification evidence.",
    "- [Task data](data.md): durable task facts.",
    "- [Prompts](prompts.md): the user's prompts to each agent.",
    "",
  ].join("\n");
}

/** What, when the model did not name the task: the typed title, then the typed summary. */
export function typedWhat(title: string, summary: string | null): string {
  const t = oneLine(title, 80).replace(/[.!?]+$/, "");
  const s = oneLine(summary ?? "", 300);
  return s === "" ? `${t}.` : `${t}. ${s}`;
}
