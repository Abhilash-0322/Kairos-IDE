// Terminal state defaults follow the terminal model's 2,000-line v1 retention
// contract. Return a fresh wire value so one launch cannot mutate another's spec.
const ANSI = [
  "#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",
  "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff",
] as const;

export function terminalModelSpec() {
  return { scrollback_lines: 2_000, palette: { fg: "#e5e5e5", bg: "#000000", cursor: "#e5e5e5", ansi: [...ANSI] } };
}
