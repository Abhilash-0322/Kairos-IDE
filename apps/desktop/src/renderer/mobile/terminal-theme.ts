// KAI-176: the phone terminal's colors, followed live. The terminal (TerminalView's follow
// mode), the prompt line inside it, and the Settings › Terminal sample all use followTheme:
// "Match Kairos" for the app's light or dark mode, so a change under Settings › Appearance
// (or iOS switching modes, under System) recolors all three at once.
import { useSyncExternalStore, type CSSProperties } from "react";
import { followTheme, watchAppTheme, type TerminalTheme } from "../terminal-appearance.js";

const subscribe = (notify: () => void) => {
  const watch = watchAppTheme(notify);
  return () => watch.dispose();
};
const snapshot = () => followTheme();

export function useTerminalTheme(): TerminalTheme {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The custom properties mobile.css reads for the terminal's background, text, and dim text. */
export function terminalColorVars(theme: TerminalTheme): CSSProperties {
  return { "--m-term-bg": theme.background, "--m-term-fg": theme.foreground, "--m-term-dim": theme.brightBlack } as CSSProperties;
}
