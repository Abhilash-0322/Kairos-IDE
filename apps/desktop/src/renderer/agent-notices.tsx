// KAI-240: why messages do not reach an agent, in kairosd's own sentences: a person's unsent text holds
// them back (`messages_waiting`), or the agent runs without Kairos's hooks (`hooks_off`). One component
// for the agent pane, Supervise's panes and the phone. Only agent.get carries the two fields, so a view
// built from task rows reads them with useAgentNotices.
import { useEffect, useState } from "react";
import type { AgentView } from "@kairos/ksp/ksp";
import { eventMeaning, type ListModel } from "./load.js";

export type Notices = Pick<AgentView, "messages_waiting" | "hooks_off">;

/** kairosd's sentence with its `command` shown as code, which can be selected and copied. */
const withCommand = (text: string) => text.split("`").map((part, i) => (i % 2 === 1 ? <code key={i} style={{ userSelect: "text" }}>{part}</code> : part));

/** The notices in full, as banners. */
export function AgentNotices({ agent }: { agent: Notices }) {
  const { messages_waiting: waiting, hooks_off: off } = agent;
  return (
    <>
      {waiting !== undefined ? <div className="banner" role="status" data-messages-waiting={waiting.count}>{waiting.text}</div> : null}
      {off !== undefined ? <div className={`banner${off.messages === "none" ? " bad" : ""}`} role="status" data-hooks-off={off.messages}>{withCommand(off.text)}</div> : null}
    </>
  );
}

/** The same banners as one line each, laid over a terminal's top edge (TerminalView `over`); More shows all of it. */
export function AgentNoticeLines({ agent }: { agent: Notices }) {
  const [open, setOpen] = useState(false);
  if (agent.messages_waiting === undefined && agent.hooks_off === undefined) return null;
  return (
    <div className={`agent-notice-lines${open ? " open" : ""}`}>
      <div className="agent-notice-texts"><AgentNotices agent={agent} /></div>
      <button type="button" aria-expanded={open} aria-label={open ? "Show less of this notice" : "Show all of this notice"} onClick={(e) => { e.stopPropagation(); setOpen(!open); }}>{open ? "Less" : "More"}</button>
    </div>
  );
}

/** A few words for a place with no room for a sentence (the phone's session grid). */
export function noticeWords(agent: Notices): string[] {
  const { messages_waiting: waiting, hooks_off: off } = agent;
  return [
    ...(waiting === undefined ? [] : [waiting.count === 1 ? "message waiting" : `${waiting.count} messages waiting`]),
    ...(off === undefined ? [] : [off.messages === "none" ? "gets no messages" : "messages may wait"]),
  ];
}

const NONE: Notices = {};
/** Events come in bursts; one read answers them all. */
const READ_AFTER_MS = 200;

/** Reads the notices of an agent with a live terminal, again after each event about it or its task's schedules. */
export function useAgentNotices(loads: ListModel, agent: Pick<AgentView, "agent_id" | "task_id" | "runtime">): Notices {
  const { agent_id: agentId, task_id: taskId, runtime } = agent;
  const key = runtime === null ? null : `${agentId}/${runtime.session_id}/${runtime.runtime_epoch}`;
  const [found, setFound] = useState<{ key: string; notices: Notices } | null>(null);
  useEffect(() => {
    if (key === null) return;
    let gone = false, reading = false, again = false, loadId: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = async () => {
      if (reading) { again = true; return; }
      reading = true;
      try {
        const { agent: view } = await loads.read("agent.get", { agent_id: agentId }) as unknown as { agent: AgentView };
        const { messages_waiting, hooks_off } = view;
        if (!gone) setFound({ key, notices: { ...(messages_waiting === undefined ? {} : { messages_waiting }), ...(hooks_off === undefined ? {} : { hooks_off }) } });
      } catch {
        // The last answer stays; the next event or load reads again.
      } finally {
        reading = false;
        if (again && !gone) { again = false; soon(); }
      }
    };
    const soon = () => { timer ??= setTimeout(() => { timer = null; void read(); }, READ_AFTER_MS); };
    const offs = [
      loads.onEvent((msg) => {
        const { type, body, payload } = eventMeaning(msg);
        if (payload["agent_id"] === agentId || body["aggregate_id"] === agentId || (type === "schedule.updated" && payload["task_id"] === taskId)) soon();
      }),
      loads.subscribe((state) => {
        if (state.loadId === loadId) return;
        loadId = state.loadId;
        if (loadId !== null) soon();
      }),
    ];
    return () => { gone = true; if (timer !== null) clearTimeout(timer); for (const off of offs) off(); };
  }, [loads, agentId, taskId, key]);
  return found !== null && found.key === key ? found.notices : NONE;
}
