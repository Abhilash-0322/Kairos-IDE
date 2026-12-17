// How many columns and rows fit a terminal's box (KAI-240). Pure, so node tests drive it.
export type Cell = { width: number; height: number };

/** xterm's render service, read the way xterm's own fit addon reads it: no public API has the drawn cell. */
type RenderService = { dimensions?: { css?: { cell?: Partial<Cell> } }; onDimensionsChange?: (listener: () => void) => { dispose(): void } };
export const renderService = (term: unknown): RenderService | undefined => (term as { _core?: { _renderService?: RenderService } })._core?._renderService;

/**
 * The cell xterm draws now. Its WebGL renderer cuts a character to whole device pixels (7.83 to 7 on a
 * plain display, 7.5 on a Retina one) and its DOM renderer does not, so the font's own width left up to
 * 12 % of the pane empty. Null until xterm has measured its font.
 */
export function drawnCell(term: unknown): Cell | null {
  const cell = renderService(term)?.dimensions?.css?.cell;
  return cell !== undefined && (cell.width ?? 0) > 0 && (cell.height ?? 0) > 0 ? { width: cell.width!, height: cell.height! } : null;
}

/** The character width WebGL will draw, for a size chosen before a terminal exists. */
export const webglWidth = (width: number, dpr: number): number => Math.max(1, Math.floor(width * dpr)) / dpr;

/** xterm draws its scrollbar over the right edge while scrolling, so text stays out of that strip. */
export const SCROLLBAR_WIDTH = 14;

export function gridFor(box: { clientWidth: number; clientHeight: number }, cell: Cell, scrollbar = SCROLLBAR_WIDTH): { cols: number; rows: number } {
  // A hair of tolerance: 47 cells of 7.1 px are not "46.99999" columns.
  const fit = (space: number, size: number) => Math.floor(space / size + 1e-6);
  return { cols: Math.max(2, fit(box.clientWidth - scrollbar, cell.width)), rows: Math.max(1, fit(box.clientHeight, cell.height)) };
}
