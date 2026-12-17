// Focus Queue's card "New Agent" (KAI-099). The button opens the New Agent
// sheet (Sheets.tsx NewAgentSheet): a prompt, a name, and the launch options
// New Task shares (Codex, Claude, Kimi, Shell with model, effort, and "Start
// the agent with this prompt"). The button keeps the launch's phase, so it stays
// disabled and shows "Launching…" or "Needs a human" until a terminal outcome,
// even after the sheet closes (M16 section 5, M15 section 6.5).
import { useState } from "react";
import type { TaskView } from "@kairos/ksp/ksp";
import type { KairosBridge } from "../bridge.js";
import type { CommandPhase } from "../commands.js";
import { LAUNCH_PROFILES, rememberedProfile } from "../launch-options.js";
import { NewAgentSheet, PromptDraftEntry } from "./Sheets.js";
import type { TaskPromptDraft } from "./task-drafts.js";
import { IconAgentPlus } from "./icons.js";

/** session.create for New Agent; the optional name and description (Wave 2, Lane 10) only when filled. */
export function sessionCreateBody(commandId: string, taskId: string, provider: string, options: Record<string, unknown>, dims: { cols: number; rows: number }, naming: { title?: string; description?: string } = {}): Record<string, unknown> {
  return { command_id: commandId, task_id: taskId, agent_id: null, provider, provider_options: options, ...dims, ...naming };
}

export function NewAgentButton(props: {
  bridge: KairosBridge;
  task: TaskView;
  onLaunched: (agentId: string) => void;
  onSucceeded?: () => void;
  dimensions?: (() => { cols: number; rows: number }) | undefined;
  /** Opens the sheet at first render (the 1.9a LaunchButton shape). */
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(props.defaultOpen === true);
  const [initialDraft, setInitialDraft] = useState<TaskPromptDraft | null>(null);
  const [phase, setPhase] = useState<CommandPhase | null>(null);
  const busy = phase?.phase === "running" || phase?.phase === "review";
  const label = phase?.phase === "running" ? phase.label : phase?.phase === "review" ? "Needs a human" : "New Agent";
  return (
    <div className="fq-new-agent" onClick={(e) => e.stopPropagation()}>
      <div className="fq-split">
        <PromptDraftEntry projectId={props.task.project_id} taskId={props.task.task_id} disabled={busy}
          onChoose={(draft) => { setInitialDraft(draft); setOpen(true); }}>
          <button type="button" className="fq-split-main primary" onClick={() => { setInitialDraft(null); setOpen(true); }} disabled={busy} title="Start an agent on this task with a prompt">
            <IconAgentPlus />
            <span>{label}</span>
          </button>
        </PromptDraftEntry>
        <span className="fq-new-agent-provider">{LAUNCH_PROFILES[rememberedProfile()].label}</span>
      </div>
      {phase?.phase === "failed" && !open ? <div className="fq-card-message">{phase.message}</div> : null}
      {open ? (
        <NewAgentSheet key={props.task.task_id} bridge={props.bridge} task={props.task} initialDraft={initialDraft} onClose={() => setOpen(false)} onLaunched={props.onLaunched}
          onSucceeded={props.onSucceeded} onPhase={setPhase} dimensions={props.dimensions} />
      ) : null}
    </div>
  );
}
