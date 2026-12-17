// Live agent status (KAI-104): a variant of the data extraction agent that, for each user prompt
// an agent receives, writes one phrase naming that agent's current work in terms of its own scope
// ("creating pipeline filter…"). One tool-free model call on the extraction model settings; the
// answer is validated here and written through `agent.activity`. The prompt is untrusted user data.
import { ACTIVITY_LIMIT } from "@kairos/domain/builtin-agent-instructions";
export { ACTIVITY_LIMIT, ACTIVITY_SYSTEM_PROMPT, ACTIVITY_INSTRUCTIONS, activityMessage, type ActivityAgent, type ActivityContext } from "@kairos/domain/builtin-agent-instructions";
import { oneLine } from "./model-call.js";

export const ACTIVITY_MIN_WORDS = 2;
export const ACTIVITY_MAX_WORDS = 6;

export const ACTIVITY_SCHEMA = {
  type: "object",
  properties: { activity: { type: "string" } },
  required: ["activity"],
  additionalProperties: false,
} as const;

/** Calls per prompt: a refused answer gets one retry that says why, so a near miss still updates the row. */
export const ACTIVITY_ATTEMPTS = 2;

/** The retry's user message: the same request, plus the refused answer and the rule it broke. */
export function activityRetryMessage(message: string, refused: unknown, reason: string): string {
  const shown = typeof refused === "string" ? oneLine(refused, 120) : "(no activity string)";
  return `${message}\n\nYour previous answer was refused (${reason}): ${shown}\nWrite a new activity that follows every rule above: ${ACTIVITY_MIN_WORDS} to ${ACTIVITY_MAX_WORDS} words, at most ${ACTIVITY_LIMIT} characters, starting with a present participle.`;
}

const TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/;
const QUOTES = /["'`“”‘’«»]/u;
/** An apostrophe between letters ("user's", "user’s") is part of a word, not a quote mark. */
const APOSTROPHE = /(?<=\p{L})['’](?=\p{L})/gu;

/** The phrase to write, or why the answer is refused. Normalizes trim, case, and the trailing ellipsis. */
export function validatedActivity(answer: Record<string, unknown>): { ok: true; text: string } | { ok: false; reason: string } {
  const raw = answer["activity"];
  if (typeof raw !== "string") return { ok: false, reason: "no activity string" };
  let text = raw.replace(/\s+/g, " ").trim().replace(/\s*(?:\.{2,}|…)+$/u, "").replace(/[.!]+$/, "").trim();
  if (text === "") return { ok: false, reason: "empty" };
  if (QUOTES.test(text.replace(APOSTROPHE, ""))) return { ok: false, reason: "quotes" };
  if (TICKET.test(text)) return { ok: false, reason: "ticket id" };
  text = text[0]!.toLowerCase() + text.slice(1);
  const words = text.split(" ");
  if (words.length < ACTIVITY_MIN_WORDS || words.length > ACTIVITY_MAX_WORDS) return { ok: false, reason: `${words.length} words` };
  if (!/^[a-z]+ing$/.test(words[0]!)) return { ok: false, reason: "not a present participle" };
  text = `${text}…`;
  if ([...text].length > ACTIVITY_LIMIT) return { ok: false, reason: "too long" };
  return { ok: true, text };
}
