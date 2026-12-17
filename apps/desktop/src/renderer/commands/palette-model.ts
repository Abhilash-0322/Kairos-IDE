// KAI-091 lane 10: what the Cmd+K palette lists and how it ranks and navigates. Four
// sources: commands (run), tasks (open the task's plan), agents (open the terminal), and
// open panels (focus). Pure: the host passes the loaded list, the open panels, and the
// actions, so node tests cover ranking and keyboard navigation without a DOM.
import type { AgentView } from "@kairos/ksp/ksp";
import { fuzzyMatch } from "./fuzzy.js";

export type PaletteGroup = "command" | "panel" | "agent" | "task";
export const GROUP_ORDER: readonly PaletteGroup[] = ["command", "panel", "agent", "task"];
export const GROUP_LABELS: Readonly<Record<PaletteGroup, string>> = { command: "Commands", panel: "Open panels", agent: "Agents", task: "Tasks" };
/** The most rows the palette renders; a narrower query finds the rest. */
export const PALETTE_LIMIT = 60;

export type PaletteItem = {
  id: string;
  group: PaletteGroup;
  title: string;
  /** Secondary text: an agent's description, a task key, a panel kind. */
  detail: string | null;
  /** Matched with the title but never shown, such as an agent's full ID. */
  keywords?: string;
  shortcut?: string;
  enabled: boolean;
  run: () => void;
};

export type RankedItem = PaletteItem & { titleIndices: number[] };

/** The agent's label: its title, else the first 8 characters of its ID (FQ agent rows). */
export function agentLabel(agent: Pick<AgentView, "agent_id"> & { title?: string | null }): string {
  return typeof agent.title === "string" && agent.title.trim() !== "" ? agent.title : agent.agent_id.slice(0, 8);
}

/** The agent's own title from the loaded list, or null when it has none (agent panel tabs). */
export function namedAgentTitle(state: { tasks: readonly { agents?: readonly (Pick<AgentView, "agent_id"> & { title?: string | null })[] }[] }, agentId: string): string | null {
  for (const task of state.tasks) {
    const agent = task.agents?.find((a) => a.agent_id === agentId);
    if (agent !== undefined) return typeof agent.title === "string" && agent.title.trim() !== "" ? agent.title : null;
  }
  return null;
}

export type PaletteTask = { task_id: string; title: string; key?: string; status: string; agents?: (AgentView & { title?: string | null; description?: string | null })[] };
export type PalettePanel = { id: string; title: string; kind: string; detail?: string };

export type PaletteSources = {
  commands: { id: string; title: string; group?: string; keywords?: string; shortcut?: string; enabled: boolean; run: () => void }[];
  tasks: readonly PaletteTask[];
  panels: readonly PalettePanel[];
  activePanelId: string | null;
  openPlan: (task: PaletteTask) => void;
  openAgent: (agentId: string) => void;
  focusPanel: (panelId: string) => void;
};

export function paletteItems(src: PaletteSources): PaletteItem[] {
  const items: PaletteItem[] = src.commands.map((c) => ({
    id: `command:${c.id}`, group: "command", title: c.title, detail: c.group ?? null,
    ...(c.keywords === undefined ? {} : { keywords: c.keywords }),
    ...(c.shortcut === undefined ? {} : { shortcut: c.shortcut }),
    enabled: c.enabled, run: c.run,
  }));
  for (const panel of src.panels) {
    if (panel.id === src.activePanelId || panel.kind === "welcome") continue; // Already in front, or nothing to go to.
    items.push({ id: `panel:${panel.id}`, group: "panel", title: panel.title, detail: panel.detail ?? panel.kind, keywords: panel.kind, enabled: true, run: () => src.focusPanel(panel.id) });
  }
  for (const task of src.tasks) {
    for (const agent of task.agents ?? []) {
      const description = typeof agent.description === "string" && agent.description.trim() !== "" ? agent.description : null;
      items.push({
        id: `agent:${agent.agent_id}`, group: "agent", title: agentLabel(agent),
        detail: description ?? `${agent.provider} on ${task.key ?? task.title}`,
        keywords: `${agent.agent_id} ${agent.provider} ${task.title}`,
        enabled: true, run: () => src.openAgent(agent.agent_id),
      });
    }
  }
  for (const task of src.tasks) {
    items.push({
      id: `task:${task.task_id}`, group: "task", title: task.title, detail: task.key === undefined ? "Open plan" : `${task.key}: open plan`,
      keywords: `${task.key ?? ""} ${task.status} plan`,
      enabled: true, run: () => src.openPlan(task),
    });
  }
  return items;
}

/**
 * Ranks for a query. An empty query keeps source order (commands, open panels, agents,
 * tasks), with disabled rows last in their group. Otherwise the title match counts most, then
 * matches in the hidden keywords and the detail; ties keep group order. Disabled rows sort last.
 */
export function rankItems(items: readonly PaletteItem[], query: string, limit = PALETTE_LIMIT): RankedItem[] {
  const ranked: { item: RankedItem; score: number; order: number }[] = [];
  items.forEach((item, order) => {
    const title = fuzzyMatch(query, item.title);
    // Hidden keywords and the detail match only word by word as substrings: a fuzzy
    // subsequence over a long description matches almost any short query.
    const extra = title === null && containsWords(`${item.keywords ?? ""} ${item.detail ?? ""}`, query);
    if (title === null && !extra) return;
    const score = title !== null ? title.score + 20 : 0;
    ranked.push({ item: { ...item, titleIndices: title?.indices ?? [] }, score: item.enabled ? score : score - 1000, order });
  });
  if (query.trim() !== "") {
    ranked.sort((a, b) => b.score - a.score || GROUP_ORDER.indexOf(a.item.group) - GROUP_ORDER.indexOf(b.item.group) || a.order - b.order);
  } else {
    // Review nit: disabled rows sink within their own group, so a group header never repeats.
    ranked.sort((a, b) => GROUP_ORDER.indexOf(a.item.group) - GROUP_ORDER.indexOf(b.item.group) || (a.item.enabled === b.item.enabled ? 0 : a.item.enabled ? -1 : 1) || a.order - b.order);
  }
  return ranked.slice(0, limit).map((r) => r.item);
}

/** True when every whitespace-separated word of the query occurs in the text (case-insensitive). */
export function containsWords(text: string, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter((word) => word !== "");
  const lower = text.toLowerCase();
  return words.length > 0 && words.every((word) => lower.includes(word));
}

/** Keyboard navigation: the next enabled row in a direction, wrapping; -1 when none is enabled. */
export function moveSelection(items: readonly { enabled: boolean }[], from: number, step: 1 | -1): number {
  if (items.length === 0) return -1;
  for (let n = 1; n <= items.length; n += 1) {
    const i = (((from + step * n) % items.length) + items.length) % items.length;
    if (items[i]!.enabled) return i;
  }
  return -1;
}

/** The row a fresh list selects: the first enabled one. */
export const firstEnabled = (items: readonly { enabled: boolean }[]): number => items.findIndex((item) => item.enabled);

/** Splits a title into plain and matched runs for highlighting. */
export function highlightRuns(text: string, indices: readonly number[]): { text: string; hit: boolean }[] {
  const hits = new Set(indices);
  const runs: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const hit = hits.has(i);
    const last = runs[runs.length - 1];
    if (last !== undefined && last.hit === hit) last.text += text[i];
    else runs.push({ text: text[i]!, hit });
  }
  return runs;
}
