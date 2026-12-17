// KAI-124: the rules Kairos itself adds to every launch, beside a project's signed contracts.
// Ported from Focus Queue: FocusQueueOrchestratorRules (AgentContract.swift) and the launch brief's
// CLI lines (TaskContext.swift), with each focus-queue-session command replaced by its `kairos`
// equivalent. Focus Queue rules with no Kairos feature behind them (priority reviews, decision
// trees, auto-decide) are left out. Pure and browser-safe.
import type { AgentContractRole } from "./model.js";

export const KAIROS_ORCHESTRATOR_RULES_TITLE = "Kairos orchestrator rules:";

/** Focus Queue's built-in orchestrator rules, ported to the `kairos` CLI. */
export const KAIROS_ORCHESTRATOR_RULES = [
  "- **Act, do not announce.** When the work needs another agent, start it yourself; never ask the user to. Run `kairos session create --task <KEY> --provider claude --prompt \"<brief>\"` (add `--role orchestrator` for a sub-orchestrator; Codex also needs `--binary \"$(command -v codex)\"`). Each agent gets its own worktree and branch; the command prints its agent and session IDs.",
  "- **Brief completely.** The prompt is the only message a sub-agent gets from you: state its objective, files, success criteria, and that it commits on its own branch and logs to the task's agent-log.md.",
  // KAI-179 (the maintainer, 2026-12-09): a task made without context shows nothing in Review.
  "- **Give every task context.** After `kairos task create`, write the task's plan.md right away (What, Why, How, Success criteria, links to sources), even when no agent starts yet; its path is the command's `next` line.",
  "- **Parallel by default.** Start independent agents at once. Hold one back only when it consumes another's output, and log that dependency in agent-log.md.",
  "- **Watch, then verify.** `kairos session list --task <KEY>` shows each agent's state and `kairos workspace inspect --agent <id>` its worktree. Review a sub-agent's commits before you merge or report them.",
  "- **Bias for experimentation.** Ask the user only about pivotal high-level design or the logic of an important, complex pipeline. Try implementation questions instead and log the choice with its evidence.",
].join("\n");

export const KAIROS_ORCHESTRATOR_RULES_LINES: readonly string[] = [KAIROS_ORCHESTRATOR_RULES_TITLE, KAIROS_ORCHESTRATOR_RULES];

/**
 * The Kairos lines every launch carries: who the agent is, where its task files live, how to
 * start a sub-agent, and how to schedule a future run (KAI-128). `taskDir` is `<support>/tasks/<KEY>`.
 */
export function kairosBriefLines(input: { taskKey: string; agentId: string; taskDir: string }): string[] {
  const { taskKey, agentId, taskDir } = input;
  return [
    `Kairos task ${taskKey}, agent ${agentId}. Task folder ${taskDir}: plan.md, agent-log.md, data.md, evidence/.`,
    "The `kairos` CLI drives Kairos from this shell; `kairos --help` lists every command.",
    `Sub-agents are Kairos agents: \`kairos session create --task ${taskKey} --provider claude --prompt "<brief>"\`, not your CLI's in-process subagents.`,
    "Scheduling: `kairos schedule add <TASK> <title> <prompt> --in <min>|--at \"<HH:mm|yyyy-MM-dd HH:mm>\" [--every <min>] [--provider <name>]` registers a future agent launch; add `--resume-agent <AGENT-ID> (--latest-at <time>|--grace-minutes <min>)` for one prompt to that exact live session, never a launch or reopen. `schedule list [<TASK>]`, `cancel <ID>`, `retime <ID> --in|--at`. They fire with the app closed. Register any future run you promise.",
    "Launch options (session create and schedule add): `--role`, `-- <provider args>`, `--exit-when-idle <min>`. A schedule also takes `--permissions <mode>`, `--window-end <time> --on-late skip|next-day`, or `--command -- <argv>` to run a command, not an agent. `kairos agent get <id>` shows the revision `agent update` needs.",
    // KAI-155: the one way an agent reaches the user mid-run; a contract's "raise `attention`" means this.
    "Notify: `kairos notify --title <t> --body <text> [--file <md>]` alerts the user now (Mac banner; email or iMessage reach the phone, per Settings › Notifications); --task defaults to yours. Use it to raise `attention`: a decision, a blocker, or finished work someone waits on, never routine progress.",
    // KAI-231: how a notice reads. Its own line, so each brief line stays within its 450-byte budget.
    "Notify text: `--title` is short and scannable (\"Antigravity signing is ready\"). `--body` is 1 to 3 short sentences, need-to-know only: the outcome, the time if it matters, and exact QA or action items (\"App installed at 11:32 PM, ready to QA. Check x, y, z.\"). Never put commit hashes, file paths, branch names, internal IDs, test counts, or implementation detail in it; a detailed report goes in a .md file via `--file <md>`.",
    // KAI-231: notice lifetime and viewing expectation.
    "Notify auto-clear: notices auto-clear 3d after viewed (clicking the task counts as viewed). Keeping the default is recommended so the user sees it; pass `--auto-clear <N[m|h|d]|off>` only when needed.",
  ];
}

/**
 * A launch prompt that asks this agent to start or coordinate other agents (KAI-124). Kept narrow:
 * a prompt about agents as a topic should stay engineering; the placement model corrects a miss on
 * the agent's next launch.
 */
const ORCHESTRATOR_ASK = new RegExp([
  String.raw`\bsub[- ]?agents?\b`,
  String.raw`\borchestrate\b`,
  String.raw`\b(?:as|be|you are|you're)\s+(?:the\s+|an?\s+)?orchestrator\b`,
  String.raw`\bparallel\s+agents\b|\bagents\s+in\s+parallel\b`,
  String.raw`\b(?:spawn|launch|start|dispatch|kick off|fan out|delegate to)\s+(?:(?:[\w-]+\s+){0,3}?agents\b|(?:another|an?(?:\s+new)?|one\s+more)\s+(?:[\w-]+\s+)?agent\b)`,
].join("|"), "i");

/** "orchestrator" when the prompt asks for other agents, else null (no opinion). */
export function launchRoleFromPrompt(prompt: string | null | undefined): AgentContractRole | null {
  return typeof prompt === "string" && ORCHESTRATOR_ASK.test(prompt) ? "orchestrator" : null;
}

/** An agent as a role message names it (KAI-236). */
export interface RoleMessageAgent { agent_id: string; title: string | null; provider: string }
const named = (a: RoleMessageAgent): string => `"${(a.title ?? `${a.provider} agent`).replace(/\s+/g, " ").trim()}" (agent ${a.agent_id})`;
const namedAll = (agents: readonly RoleMessageAgent[]): string => agents.map(named).join(" and ");
const REPORT_TO = (a: RoleMessageAgent): string => `\`kairos agent message ${a.agent_id} "<text>"\``;

/** KAI-236: the line an engineering agent's launch carries when its task has an orchestrator; null without one. */
export function orchestratorBriefLine(orchestrators: readonly RoleMessageAgent[]): string | null {
  const [first] = orchestrators;
  if (first === undefined) return null;
  return `Orchestrator: ${namedAll(orchestrators)} coordinates this task. Acknowledge it in your first reply, take assignments from it, and report blockers and finished work to it: ${REPORT_TO(first)}.`;
}

/**
 * KAI-236: what kairosd types into a live agent after the user moved a task's orchestrator role
 * (`notice` as in @kairos/domain agent-role.ts). The new orchestrator gets what an orchestrator's
 * launch carries: the project's signed contract, then KAIROS_ORCHESTRATOR_RULES.
 */
export function roleMessage(input: {
  notice: "appointed" | "stepped_down" | "follow"; taskKey: string; taskTitle: string;
  orchestrators: readonly RoleMessageAgent[]; others: readonly RoleMessageAgent[]; contract: string | null;
}): string {
  const task = `${input.taskKey} ("${input.taskTitle.replace(/\s+/g, " ").trim()}")`;
  const [lead] = input.orchestrators;
  if (input.notice === "appointed") {
    return [
      `Kairos: the user made you the orchestrator of ${task}. You now coordinate its other agents; each has been told to take assignments from you.`,
      input.others.length === 0 ? "It has no other open agents yet." : `Its other open agents: ${input.others.map(named).join(", ")}.`,
      ...(input.contract === null || input.contract.trim() === "" ? [] : [input.contract.trim()]),
      ...KAIROS_ORCHESTRATOR_RULES_LINES,
      "Acknowledge this in one line, then read the task's plan.md and agent-log.md and carry on as its orchestrator.",
    ].join("\n\n");
  }
  if (input.notice === "stepped_down") {
    return lead === undefined
      ? `Kairos: the user took the orchestrator role of ${task} from you, and no agent has it now. Acknowledge in one line, start no more agents, and carry on with your own part of the task.`
      : `Kairos: you are no longer the orchestrator of ${task}; the user gave the role to ${namedAll(input.orchestrators)}. Acknowledge in one line, then add a hand-over to the task's agent-log.md: agents still running, open decisions, and next steps. After that, start no more agents, take assignments from the new orchestrator, and report to it with ${REPORT_TO(lead)}.`;
  }
  return lead === undefined
    ? `Kairos: ${task} has no orchestrator now. Acknowledge in one line, then carry on with your current work and report to the user.`
    : `Kairos: ${namedAll(input.orchestrators)} is now the orchestrator of ${task}. Acknowledge in one line, then carry on with your current work. Take assignments from it, and report blockers and finished work to it with ${REPORT_TO(lead)}.`;
}
