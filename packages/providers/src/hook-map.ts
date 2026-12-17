// Provider-neutral hook-event-to-state mapping (KAI-105, M8 sections 6.1 and 8.3). Each adapter
// declares its events as data: a key is a bare event name (`Stop`) or an event qualified by one
// payload field (`Notification[notification_type=idle_prompt]`). The most specific key wins. The
// manifest's verified `maps_to_runtime_states` supplies every state, so an unverified map proposes
// nothing (rule 1) and the raw event stays visible (rule 6); the adapter supplies only `ends`.
import type { RuntimeState } from "@kairos/domain";

export interface HookRule {
  /** The runtime state the event proposes, or null when it proposes none. */
  state: RuntimeState | null;
  /** Section 8.3 rule 8: a turn end or a session end needs corroboration from an independent source. */
  ends?: "turn" | "session";
}

/** Keyed by `<Event>` or `<Event>[<field>=<value>]`. */
export type HookEventMap = Readonly<Record<string, HookRule>>;

/** The key for an event qualified by one payload field. */
export const hookRuleKey = (event: string, field: string, value: string | boolean): string => `${event}[${field}=${String(value)}]`;

/**
 * Builds an adapter's map: every key of the verified state map gets its state; `ends` keys that the
 * state map lacks still get a rule with no state, so a turn end stays marked even when unmapped.
 * A null `states` (the manifest's map is not verified) proposes no state for any event.
 */
export function hookEventMap(states: Readonly<Record<string, RuntimeState>> | null, ends: Readonly<Record<string, "turn" | "session">> = {}): HookEventMap {
  const map: Record<string, HookRule> = {};
  for (const [key, state] of Object.entries(states ?? {})) map[key] = { state };
  for (const [key, end] of Object.entries(ends)) map[key] = { state: map[key]?.state ?? null, ends: end };
  return map;
}

/**
 * The rule for one hook payload. Qualified keys are tried in the order of `fields`, then the bare
 * event. Null: the event is not in the map. `key` is what the observation shows as `provider_state`.
 */
export function resolveHookRule(map: HookEventMap, event: string, fields: Readonly<Record<string, string | boolean | undefined>> = {}): { key: string; rule: HookRule } | null {
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const key = hookRuleKey(event, field, value);
    if (Object.hasOwn(map, key)) return { key, rule: map[key]! };
  }
  return Object.hasOwn(map, event) ? { key: event, rule: map[event]! } : null;
}
