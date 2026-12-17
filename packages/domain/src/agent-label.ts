// KAI-091 lane 10: an agent's human label (M8 section 3: `title` and `description` are
// labels and may change). Shared by session.create (a new agent's label) and agent.update.
import { refuse } from "./errors.js";

/** The longest agent title, in Unicode code points (KAI-091 lane contract, Wave 2). */
export const AGENT_TITLE_MAX = 80;
/** The longest agent description, in Unicode code points. */
export const AGENT_DESCRIPTION_MAX = 200;

const codePoints = (value: string): number => [...value].length;

/**
 * An agent label: absent is `undefined`, `null` clears it, and a string must be nonblank and
 * at most `max` code points. Used by `session.create` (a new agent's label) and `agent.update`.
 */
export function agentLabel(args: Record<string, unknown>, field: "title" | "description"): string | null | undefined {
  const value = args[field];
  if (value === undefined) return undefined;
  if (value === null) return null;
  const max = field === "title" ? AGENT_TITLE_MAX : AGENT_DESCRIPTION_MAX;
  if (typeof value !== "string" || value.trim().length === 0 || codePoints(value) > max) {
    return refuse("E_INVALID_ARGUMENT", `${field} must be null or a nonblank string of at most ${max} characters`, { field });
  }
  return value;
}
