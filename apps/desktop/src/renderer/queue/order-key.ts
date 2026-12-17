// Fractional order keys for queue reorder (M16 section 13, outline 3.4). A
// move writes one task's order_key through task.update; no other task is
// renumbered. Keys compare ordinally by UTF-16 code unit (JavaScript `<`,
// M16 section 4.1), which matches SQLite's BINARY collation for ASCII.
//
// Existing keys are UUIDv7 task IDs (M8 section 4: task.create sets order_key
// to task_id), so the helper accepts any ASCII neighbors, not just keys it
// minted. Minted digits come from base 62 ("0-9A-Za-z", ASCII order), and a
// minted key never ends in the lowest digit "0", so there is always room
// before any minted key.

export const ORDER_KEY_DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** task.update's order_key bound (SetupText, at most 200 characters). */
export const ORDER_KEY_MAX = 200;

const ZERO = ORDER_KEY_DIGITS.charCodeAt(0);
const CODES = [...ORDER_KEY_DIGITS].map((c) => c.charCodeAt(0));
const UNBOUNDED = 0x10000;

export class OrderKeyError extends Error {}
export const SHARED_KEY_MESSAGE = "Two tasks here share an order key, so nothing fits between them. Move this task to the top or bottom instead.";

/** The middle base-62 digit strictly between lo and hi, never "0" (a key must not end in the lowest digit). */
function middleDigit(lo: number, hi: number): number | null {
  const fits = CODES.filter((code) => code > lo && code < hi && code !== ZERO);
  return fits.length === 0 ? null : fits[Math.floor((fits.length - 1) / 2)]!;
}

/**
 * A key k with a < k < b. Null a means "before everything", null b "after
 * everything". Throws OrderKeyError when a >= b, when no key fits (b is a
 * prefix-adjacent pathological value), or when the key would exceed
 * ORDER_KEY_MAX.
 */
export function keyBetween(a: string | null, b: string | null): string {
  const lower = a ?? "";
  if (b !== null && lower === b) throw new OrderKeyError(SHARED_KEY_MESSAGE);
  if (b !== null && !(lower < b)) throw new OrderKeyError("The neighbors are out of order.");
  let prefix = "";
  let boundHi = b !== null;
  for (let i = 0; ; i += 1) {
    if (prefix.length >= ORDER_KEY_MAX) throw new OrderKeyError("No room left between these tasks.");
    const lo = i < lower.length ? lower.charCodeAt(i) : -1;
    let hi = UNBOUNDED;
    if (boundHi) {
      if (i >= b!.length) throw new OrderKeyError("No key fits between these tasks.");
      hi = b!.charCodeAt(i);
    }
    const digit = middleDigit(lo, hi);
    if (digit !== null) {
      const key = prefix + String.fromCharCode(digit);
      if (key.length > ORDER_KEY_MAX) throw new OrderKeyError("No room left between these tasks.");
      return key;
    }
    if (lo >= 0) {
      // Keep a's character; once it falls below b's, b no longer bounds us.
      prefix += lower[i];
      if (lo !== hi) boundHi = false;
    } else if (hi > ZERO) {
      // a has ended: "0" here sorts below b's character and is not final.
      prefix += ORDER_KEY_DIGITS[0];
      boundHi = false;
    } else {
      // b's character is "0" or below it: follow b and look one place deeper.
      prefix += b![i];
    }
  }
}

export type OrderedTask = { task_id: string; order_key: string; pinned?: boolean };
export type Placement = { kind: "top" } | { kind: "bottom" } | { kind: "before" | "after"; targetId: string };

/**
 * The order_key that moves `movedId` to `placement` in a queue-ordered list
 * (pinned first, then order_key). A task stays in its pinned group: a drop on
 * the other group lands at the group boundary. Returns null when the task is
 * already there (no request is sent).
 */
export function orderKeyFor(tasks: readonly OrderedTask[], movedId: string, placement: Placement): string | null {
  const moved = tasks.find((t) => t.task_id === movedId);
  if (moved === undefined) throw new OrderKeyError("That task is no longer in the queue.");
  const pinned = moved.pinned === true;
  const sameGroup = (t: OrderedTask) => (t.pinned === true) === pinned;
  const full = tasks.filter(sameGroup).slice().sort((x, y) => (x.order_key < y.order_key ? -1 : x.order_key > y.order_key ? 1 : 0));
  const group = full.filter((t) => t.task_id !== movedId);
  let index: number;
  if (placement.kind === "top") index = 0;
  else if (placement.kind === "bottom") index = group.length;
  else {
    const target = tasks.find((t) => t.task_id === placement.targetId);
    if (target === undefined || target.task_id === movedId) return null;
    if (!sameGroup(target)) index = pinned ? group.length : 0;
    else {
      const at = group.findIndex((t) => t.task_id === target.task_id);
      index = placement.kind === "before" ? at : at + 1;
    }
  }
  const prev = group[index - 1] ?? null;
  const next = group[index] ?? null;
  const current = full.findIndex((t) => t.task_id === movedId);
  if ((full[current - 1] ?? null) === prev && (full[current + 1] ?? null) === next) return null;
  return keyBetween(prev?.order_key ?? null, next?.order_key ?? null);
}
