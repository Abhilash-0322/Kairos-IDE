// KAI-091 lane 10: the Kairos keyboard contract (M14 focus rules, decision B). A small
// reserved shortcut set belongs to the app; every other key goes to whatever has focus,
// so a focused terminal receives it unchanged. Pure: no DOM, so node tests cover it.

/** The modifier a shortcut uses: Cmd on macOS, Ctrl elsewhere (Windows and Linux are deferred). */
export type Platform = "mac" | "other";

/** A shortcut over the primary modifier: `key` is a lowercase letter or a digit. */
export type Shortcut = { key: string; shift?: boolean };

/** The keydown fields routing reads; a DOM KeyboardEvent satisfies it. */
export type KeyInput = {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  /** 229 while an IME composes; WKWebView sends the committing Enter with 229 and isComposing false. */
  keyCode?: number;
  repeat?: boolean;
  defaultPrevented?: boolean;
};

/** True while an input method is composing: such a key is never a shortcut or a palette key. */
export const composing = (input: Pick<KeyInput, "isComposing" | "keyCode">): boolean => input.isComposing === true || input.keyCode === 229;

/**
 * The reserved set, kept small on purpose (commands/README.md has the table). A command
 * may bind only one of these; registering any other shortcut throws, so the set cannot
 * grow by accident and steal a key from a focused terminal.
 */
export const RESERVED_SHORTCUTS: Readonly<Record<string, Shortcut>> = {
  "palette.toggle": { key: "k" },
  "mode.supervise": { key: "1" },
  "mode.review": { key: "2" },
  "mode.prototype": { key: "3" },
  "task.new": { key: "n", shift: true },
  "rail.toggle": { key: "b" },
  "panel.close": { key: "w" },
  // KAI-110 lane 4: the full-screen Process view (spec "UI design brief").
  "process.open": { key: "d", shift: true },
  // KAI-127: Settings, the macOS convention. xterm sends no Meta chords, so a terminal loses nothing.
  "settings.open": { key: "," },
};

/**
 * Reserved shortcuts the app swallows even while their command is disabled. Cmd+W is the
 * macOS menu's Close Window (Tauri's default menu binds it), so letting it through would
 * close the whole window: in a leased terminal, with the palette or a sheet open, or with
 * no active panel. A terminal never uses Cmd+W (xterm sends no Meta chords), so it loses nothing.
 */
export const SWALLOWED_WHEN_DISABLED: ReadonlySet<string> = new Set(["panel.close"]);

export function detectPlatform(nav: { platform?: string; userAgent?: string } | undefined = globalThis.navigator): Platform {
  const text = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
  return /Mac|iPhone|iPad/i.test(text) ? "mac" : "other";
}

/** The pressed key as a shortcut key: a lowercase letter, or a digit read from `code` when shift changed `key`. */
function pressedKey(input: KeyInput): string {
  const digit = /^Digit([0-9])$/.exec(input.code ?? "");
  if (digit !== null) return digit[1]!;
  return input.key.length === 1 ? input.key.toLowerCase() : input.key;
}

/** True when the keydown is exactly the shortcut: the primary modifier, the shift state, and no alt or other modifier. */
export function matches(input: KeyInput, shortcut: Shortcut, platform: Platform): boolean {
  if (composing(input) || input.altKey) return false;
  const primary = platform === "mac" ? input.metaKey && !input.ctrlKey : input.ctrlKey && !input.metaKey;
  return primary && input.shiftKey === (shortcut.shift === true) && pressedKey(input) === shortcut.key;
}

export function sameShortcut(a: Shortcut, b: Shortcut): boolean {
  return a.key === b.key && (a.shift === true) === (b.shift === true);
}

/** Display text: `⌘K`, `⇧⌘N` on macOS; `Ctrl+K`, `Ctrl+Shift+N` elsewhere. */
export function formatShortcut(shortcut: Shortcut, platform: Platform): string {
  const key = shortcut.key.toUpperCase();
  if (platform === "mac") return `${shortcut.shift === true ? "⇧" : ""}⌘${key}`;
  return `Ctrl+${shortcut.shift === true ? "Shift+" : ""}${key}`;
}
