// Kairos canvas feedback instructions, shared with the CLI and Settings.
const quoted = (path: string) => (path.includes(" ") ? `"${path}"` : path);

type Item = Record<string, unknown> & { kind?: string; exportPath?: string; editsPath?: string; editCount?: number };

/** FQ UICanvasCommand.nextStep, with `kairos canvas` in place of `focus-queue-session canvas`. */
export function canvasNextStep(items: Item[], sessionEnded: boolean, file: string): string {
  const finish = items.find((item) => item.kind === "finish");
  if (finish !== undefined) {
    return `The human clicked Save and Finish. Read the final markup at ${finish.exportPath ?? "the .edited.html export"} (edit log: ${finish.editsPath ?? "the .edits.json export"}), reproduce that exact look in the real component with full functionality, and report in chat. Do not reopen the canvas.`;
  }
  const applied = items.find((item) => item.kind === "edits");
  if (applied !== undefined) {
    return `The human applied ${applied.editCount ?? 0} edit(s) to the preview. Rewrite the mockup file from ${applied.exportPath ?? "the .edited.html export"} (keep it self-contained), then run \`kairos canvas await ${quoted(file)} --reply "<what you changed>"\` to keep listening.`;
  }
  if (sessionEnded) return "The human sent this and ended the canvas. Address it and report in chat; do not reopen the canvas uninvited.";
  return `Make the requested change in the mockup file; the preview live-reloads and re-applies the human's pending edits. Then run \`kairos canvas await ${quoted(file)} --reply "<what you changed>"\` to answer and keep listening.`;
}
