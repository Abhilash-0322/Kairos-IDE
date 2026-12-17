// KAI-221: VS Code style change marks in the editor. Beside the line numbers, a green dot marks
// every line that differs from the agent's workspace base, and a red dot marks the line below
// removed base lines. The chunks come from @codemirror/merge and follow the user's typing
// incrementally (Chunk.updateB), so the marks stay true while editing.
import { Chunk } from "@codemirror/merge";
import { RangeSet, RangeSetBuilder, StateField, Text, type Extension } from "@codemirror/state";
import { gutter, GutterMarker } from "@codemirror/view";

export type LineChange = "changed" | "deleted";

/** Past this budget a diff falls back to imprecise (coarser) chunks instead of stalling typing. */
const BUILD = { timeout: 250 } as const;
const UPDATE = { timeout: 50 } as const;

/** The base text as a CodeMirror document, split the way the editor splits lines. */
export function baseDoc(base: string): Text {
  return Text.of(base.split(/\r\n?|\n/));
}

/** Past this many line pairs a chunk is marked whole rather than refined line by line. */
const REFINE_CELLS = 200_000;

/** The 1-based line numbers a chunk spans on one side (empty when it removes or inserts only). */
function chunkLines(doc: Text, from: number, to: number): { first: number; count: number } {
  const first = doc.lineAt(Math.min(from, doc.length)).number;
  if (from >= to) return { first, count: 0 };
  const last = doc.lineAt(Math.min(to - 1, doc.length)).number;
  return { first, count: last - first + 1 };
}

/**
 * The 1-based lines of `b` to mark: "changed" for lines that differ from `a`, "deleted" for the
 * line after removed `a` lines (the last line when the removal is at the end). Chunks come from a
 * character diff, which can fold a short unchanged run between two edits into one chunk, so each
 * chunk is refined by a line diff (LCS) and its unchanged lines stay unmarked, as in VS Code.
 * Ascending, one per line.
 */
export function lineChanges(chunks: readonly Chunk[], a: Text, b: Text): { line: number; kind: LineChange }[] {
  const out = new Map<number, LineChange>();
  const deleted = (n: number) => {
    if (!out.has(n)) out.set(n, "deleted");
  };
  for (const chunk of chunks) {
    const ca = chunkLines(a, chunk.fromA, chunk.toA);
    const cb = chunkLines(b, chunk.fromB, chunk.toB);
    const after = cb.count > 0 ? cb.first + cb.count : b.lineAt(Math.min(chunk.toB, b.length)).number;
    const at = (j: number) => Math.min(cb.first + j < after ? cb.first + j : after, b.lines);
    if (ca.count === 0 || cb.count === 0 || ca.count * cb.count > REFINE_CELLS) {
      for (let j = 0; j < cb.count; j += 1) out.set(cb.first + j, "changed");
      if (cb.count === 0 && ca.count > 0) deleted(at(0));
      continue;
    }
    const la = Array.from({ length: ca.count }, (_, i) => a.line(ca.first + i).text);
    const lb = Array.from({ length: cb.count }, (_, j) => b.line(cb.first + j).text);
    // lcs[i][j]: the longest common run of la[i..] and lb[j..], row-major in one array.
    const w = cb.count + 1;
    const lcs = new Uint32Array((ca.count + 1) * w);
    for (let i = ca.count - 1; i >= 0; i -= 1) {
      for (let j = cb.count - 1; j >= 0; j -= 1) {
        lcs[i * w + j] = la[i] === lb[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    let removed = false;
    let added = false;
    const flush = () => {
      if (removed && !added) deleted(at(j));
      removed = false;
      added = false;
    };
    while (i < ca.count || j < cb.count) {
      if (i < ca.count && j < cb.count && la[i] === lb[j]) {
        flush();
        i += 1;
        j += 1;
      } else if (j < cb.count && (i === ca.count || lcs[i * w + j + 1]! >= lcs[(i + 1) * w + j]!)) {
        out.set(cb.first + j, "changed");
        added = true;
        j += 1;
      } else {
        removed = true;
        i += 1;
      }
    }
    flush();
  }
  return [...out].sort((x, y) => x[0] - y[0]).map(([line, kind]) => ({ line, kind }));
}

/** Convenience for tests and one-off checks: the marks for a base and a worktree text. */
export function changedLines(base: string, work: string): { line: number; kind: LineChange }[] {
  const a = baseDoc(base);
  const doc = baseDoc(work);
  return lineChanges(Chunk.build(a, doc, BUILD), a, doc);
}

class ChangeDot extends GutterMarker {
  readonly kind: LineChange;
  constructor(kind: LineChange) {
    super();
    this.kind = kind;
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof ChangeDot && other.kind === this.kind;
  }
  override toDOM(): Node {
    const el = document.createElement("span");
    el.className = `files-change-dot change-${this.kind === "changed" ? "added" : "deleted"}`;
    el.title = this.kind === "changed" ? "Changed since the base commit" : "Lines removed above";
    return el;
  }
}

const DOTS: Record<LineChange, ChangeDot> = { changed: new ChangeDot("changed"), deleted: new ChangeDot("deleted") };

type Marks = { chunks: readonly Chunk[]; set: RangeSet<GutterMarker> };

function markSet(chunks: readonly Chunk[], a: Text, doc: Text): RangeSet<GutterMarker> {
  const builder = new RangeSetBuilder<GutterMarker>();
  for (const { line, kind } of lineChanges(chunks, a, doc)) {
    const from = doc.line(line).from;
    builder.add(from, from, DOTS[kind]);
  }
  return builder.finish();
}

/** The editor extension: a narrow gutter right of the line numbers with the change dots against `base`. */
export function changeGutter(base: string): Extension {
  const a = baseDoc(base);
  const marks = StateField.define<Marks>({
    create(state) {
      const chunks = Chunk.build(a, state.doc, BUILD);
      return { chunks, set: markSet(chunks, a, state.doc) };
    },
    update(value, tr) {
      if (!tr.docChanged) return value;
      const chunks = Chunk.updateB(value.chunks, a, tr.newDoc, tr.changes, UPDATE);
      return { chunks, set: markSet(chunks, a, tr.newDoc) };
    },
  });
  return [
    marks,
    gutter({
      class: "files-change-gutter",
      markers: (view) => view.state.field(marks).set,
      // Holds the gutter's width while no line is marked, so the text never shifts.
      initialSpacer: () => DOTS.changed,
    }),
  ];
}
