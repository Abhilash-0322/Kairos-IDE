// KAI-091: the 1.9a sidebar is retired in favor of the Focus Queue-style
// queue rail (queue/QueueRail.tsx). This thin wrapper keeps the 1.9a props
// (onOpenAgent instead of WorkbenchIntents) for callers and tests that still
// use them; documents and file trees have nowhere to open without a
// workbench, so those intents do nothing here. Mobile counterpart:
// mobile/TasksScreen.tsx (mobile/parity.ts); change both together.
import type { KairosBridge } from "./bridge.js";
import type { ListModel } from "./load.js";
import { NewAgentButton } from "./queue/NewAgentButton.js";
import { QueueRail } from "./queue/QueueRail.js";
import type { TaskView } from "@kairos/ksp/ksp";

// The host banner moved to the queue rail; the mobile tasks screen imports it from here (KAI-097).
export { HostBanner } from "./queue/HostBanner.js";

export function Sidebar(props: { bridge: KairosBridge; model: ListModel; selectedAgentId: string | null; onOpenAgent: (agentId: string) => void; restoreTerminalFocus?: () => void; dimensions?: () => { cols: number; rows: number } }) {
  const intents = { openAgent: props.onOpenAgent, openDocument() {}, openFiles() {}, setMode() {} };
  return (
    <QueueRail
      bridge={props.bridge}
      model={props.model}
      intents={intents}
      selectedAgentId={props.selectedAgentId}
      {...(props.restoreTerminalFocus !== undefined ? { restoreTerminalFocus: props.restoreTerminalFocus } : {})}
      {...(props.dimensions !== undefined ? { dimensions: props.dimensions } : {})}
    />
  );
}

/** The 1.9a Launch control: New Agent with its provider panel open. */
export function LaunchButton(props: { bridge: KairosBridge; task: TaskView; onLaunched: (agentId: string) => void; onSucceeded?: () => void; dimensions?: (() => { cols: number; rows: number }) | undefined }) {
  return <NewAgentButton {...props} defaultOpen />;
}
