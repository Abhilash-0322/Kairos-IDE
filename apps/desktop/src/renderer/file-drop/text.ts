// KAI-174: the text a dropped file becomes. A terminal gets shell-escaped paths, as Terminal.app
// and iTerm2 type them on a drop (`/Users/me/Screen\ Shot.png `), so Claude Code and other TUIs
// that read a dropped image path from a paste recognize it. A prompt gets plain paths, quoted
// only when they hold whitespace, inserted at the caret with a space on either side as needed.
import type { DroppedFile } from "../bridge.js";

/** Characters a shell word may hold unescaped; anything else ASCII gets a backslash. */
const SHELL_SAFE = /^[A-Za-z0-9_\-./:@%+,=]$/;

/** One path as a shell word: backslash escapes, or `$'…'` when it holds control characters. */
export function shellEscapePath(path: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    const body = [...path].map((c) => {
      const code = c.codePointAt(0)!;
      if (c === "'" || c === "\\") return `\\${c}`;
      if (code < 0x20 || code === 0x7f) return `\\x${code.toString(16).padStart(2, "0")}`;
      return c;
    }).join("");
    return `$'${body}'`;
  }
  return [...path].map((c) => (c.codePointAt(0)! > 0x7f || SHELL_SAFE.test(c) ? c : `\\${c}`)).join("");
}

/** What a terminal receives for a drop: escaped paths separated by spaces, then a space. */
export function terminalDropText(files: readonly Pick<DroppedFile, "path">[]): string {
  return files.length === 0 ? "" : `${files.map((f) => shellEscapePath(f.path)).join(" ")} `;
}

/** One path for a prompt: as is, or in double quotes when it holds whitespace or a quote. */
export function promptPath(path: string): string {
  return /[\s"]/.test(path) ? `"${path.replace(/(["\\])/g, "\\$1")}"` : path;
}

export function promptDropText(files: readonly Pick<DroppedFile, "path">[]): string {
  return files.map((f) => promptPath(f.path)).join(" ");
}

/**
 * `text` inserted into `value` over the selection [start, end), with a space before it unless it
 * starts the text or follows whitespace, and after it unless whitespace follows. Returns the new
 * value and the caret after the inserted text (and its trailing space).
 */
export function insertAt(value: string, start: number, end: number, text: string): { value: string; caret: number } {
  const from = Math.max(0, Math.min(start, value.length));
  const to = Math.max(from, Math.min(end, value.length));
  const before = value.slice(0, from);
  const after = value.slice(to);
  const lead = before === "" || /\s$/.test(before) ? "" : " ";
  const trail = /^\s/.test(after) ? "" : " ";
  const inserted = `${lead}${text}${trail}`;
  return { value: `${before}${inserted}${after}`, caret: before.length + inserted.length };
}

/** A text field a drop inserts into: its value, and its selection when it has focus. */
export type DropField = { value: string; selectionStart: number | null; selectionEnd: number | null; focused: boolean };

/** Where a drop lands in a field: the caret (or selection) when it has focus, else the end. */
export function insertDrop(field: DropField, text: string): { value: string; caret: number } {
  const end = field.value.length;
  const start = field.focused && field.selectionStart !== null ? field.selectionStart : end;
  const stop = field.focused && field.selectionEnd !== null ? field.selectionEnd : end;
  return insertAt(field.value, start, stop, text);
}
