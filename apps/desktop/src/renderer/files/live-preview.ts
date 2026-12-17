// KAI-181: Obsidian-style Live Preview for the M17 editor. The document stays plain Markdown in a
// CodeMirror buffer; decorations from the Lezer Markdown tree (GFM) make it read as rendered text.
// Syntax marks (`#`, `**`, `` ` ``, `[`](url), `>`, list bullets, task brackets) are hidden unless
// the selection touches their element (inline marks) or their line (block marks), so the cursor
// always edits the real text. Tables and images become widgets while the cursor is outside them.
//
// M18 safety rules hold here as in the Reading view (viewers/MarkdownView.tsx): no element gets
// an href, src, or style from document content, images never load (an inert label shows the URL),
// external links stay inert text, and only links to files in the same root open, in the file
// column, through the onOpenDocument callback.
//
// The decorations live in one StateField (block widgets need one) recomputed when the document,
// the parse tree, the selection, or focus changes. Live Preview is offered only on the full tier
// (files up to 2 MiB with highlighting on), so a whole-tree walk per update stays cheap.
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState, Facet, StateEffect, StateField, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { classifyLink } from "../viewers/links.js";
import { slugify } from "../viewers/md-parser.js";
import { markdownElements } from "../viewers/MarkdownView.js";

export type LivePreviewConfig = {
  /** The document's root-relative path; relative links resolve against it. */
  documentPath: string;
  /** Opens a file of the same root in the file column. */
  onOpenDocument: (path: string) => void;
};

const configFacet = Facet.define<LivePreviewConfig, LivePreviewConfig>({
  combine: (values) => values[0] ?? { documentPath: "", onOpenDocument: () => undefined },
});

const setFocused = StateEffect.define<boolean>();

/** The Markdown language Live Preview parses with: GFM (tables, tasks, strikethrough), code fences highlighted by their language. */
export function livePreviewLanguage(): Extension {
  return markdown({ base: markdownLanguage, codeLanguages: languages });
}

// ---- widgets -----------------------------------------------------------------------------------

class BulletWidget extends WidgetType {
  override eq(): boolean { return true; }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-lp-bullet";
    el.textContent = "•";
    return el;
  }
}

class CheckboxWidget extends WidgetType {
  readonly checked: boolean;
  constructor(checked: boolean) { super(); this.checked = checked; }
  override eq(other: CheckboxWidget): boolean { return other.checked === this.checked; }
  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-lp-task";
    box.checked = this.checked;
    box.setAttribute("aria-label", this.checked ? "done" : "not done");
    box.addEventListener("mousedown", (event) => {
      event.preventDefault();
      if (view.state.readOnly) return;
      // The marker is "[ ]" or "[x]": the character after "[" flips.
      const at = view.posAtDOM(box);
      const marker = view.state.doc.sliceString(at, at + 3);
      if (!/^\[[ xX]\]$/.test(marker)) return;
      view.dispatch({ changes: { from: at + 1, to: at + 2, insert: this.checked ? " " : "x" }, userEvent: "input.toggle" });
    });
    return box;
  }
  override ignoreEvent(): boolean { return true; }
}

class RuleWidget extends WidgetType {
  override eq(): boolean { return true; }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-lp-hr";
    return el;
  }
}

/** An image never loads: an inert label with its alt text and URL, as the Reading view draws it. */
class ImageWidget extends WidgetType {
  readonly alt: string;
  readonly src: string;
  constructor(alt: string, src: string) { super(); this.alt = alt; this.src = src; }
  override eq(other: ImageWidget): boolean { return other.alt === this.alt && other.src === this.src; }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "viewer-md-inert viewer-md-image cm-lp-image";
    el.title = this.src;
    el.textContent = `[image: ${this.alt === "" ? "untitled" : this.alt}] `;
    const url = document.createElement("span");
    url.className = "viewer-md-url";
    url.textContent = this.src;
    el.appendChild(url);
    return el;
  }
}

class FenceLabelWidget extends WidgetType {
  readonly lang: string;
  constructor(lang: string) { super(); this.lang = lang; }
  override eq(other: FenceLabelWidget): boolean { return other.lang === this.lang; }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-lp-fence-label";
    el.textContent = this.lang;
    return el;
  }
}

/** A GFM table drawn by the Reading view's renderer; a click puts the cursor in its source. */
class TableWidget extends WidgetType {
  private root: Root | null = null;
  readonly source: string;
  readonly config: LivePreviewConfig;
  constructor(source: string, config: LivePreviewConfig) { super(); this.source = source; this.config = config; }
  override eq(other: TableWidget): boolean { return other.source === this.source && other.config.documentPath === this.config.documentPath; }
  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement("div");
    el.className = "cm-lp-table viewer-md-body";
    this.root = createRoot(el);
    this.root.render(createElement(() => markdownElements(this.source, this.config.documentPath, this.config.onOpenDocument)));
    el.addEventListener("mousedown", (event) => {
      if ((event.target as HTMLElement | null)?.closest(".viewer-md-link") != null) return;
      event.preventDefault();
      const at = view.posAtDOM(el);
      view.dispatch({ selection: { anchor: Math.min(at + 1, view.state.doc.length) } });
      view.focus();
    });
    return el;
  }
  override destroy(): void {
    const root = this.root;
    this.root = null;
    // Unmounting inside CodeMirror's update would warn about a synchronous unmount during render.
    if (root !== null) queueMicrotask(() => root.unmount());
  }
  override ignoreEvent(): boolean { return true; }
  override get estimatedHeight(): number { return 28 * Math.max(2, this.source.split("\n").length - 1); }
}

// ---- decorations -------------------------------------------------------------------------------

const hide = Decoration.replace({});
const markMuted = Decoration.mark({ class: "cm-lp-mark" });
const lineClass = (cls: string) => Decoration.line({ class: cls });

type Ctx = { state: EditorState; focused: boolean; config: LivePreviewConfig; out: Range<Decoration>[] };

/** True when a selection range touches [from, to] (an edge counts, so a cursor right after `**` reveals it). */
function touches(ctx: Ctx, from: number, to: number): boolean {
  if (!ctx.focused) return false;
  return ctx.state.selection.ranges.some((r) => r.from <= to && r.to >= from);
}

/** True when a selection range touches the line holding `pos`. */
function lineActive(ctx: Ctx, pos: number): boolean {
  const line = ctx.state.doc.lineAt(pos);
  return touches(ctx, line.from, line.to);
}

function eachLine(ctx: Ctx, from: number, to: number, fn: (lineFrom: number, lineNo: number) => void): void {
  const doc = ctx.state.doc;
  for (let n = doc.lineAt(from).number, last = doc.lineAt(to).number; n <= last; n += 1) fn(doc.line(n).from, n);
}

/** Hides a block mark and the one space after it ("# ", "> "). */
function hideMarkWithSpace(ctx: Ctx, from: number, to: number): void {
  const end = ctx.state.doc.sliceString(to, to + 1) === " " ? to + 1 : to;
  if (end > from) ctx.out.push(hide.range(from, end));
}

const INLINE_STYLE: Record<string, string> = { Emphasis: "cm-lp-em", StrongEmphasis: "cm-lp-strong", Strikethrough: "cm-lp-del", InlineCode: "cm-lp-code" };
const INLINE_MARK: Record<string, string> = { Emphasis: "EmphasisMark", StrongEmphasis: "EmphasisMark", Strikethrough: "StrikethroughMark", InlineCode: "CodeMark" };

/** Milliseconds one decoration pass may spend finishing the parse. */
const PARSE_BUDGET_MS = 30;

type TreeNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

function children(node: TreeNode, name: string): TreeNode[] {
  return node.getChildren(name);
}

function buildDecorations(ctx: Ctx): DecorationSet {
  const { state, out } = ctx;
  const doc = state.doc;
  // Parse to the end within a small budget (the parse context keeps the work, so later calls are
  // cheap); past it, the partial tree decorates what it covers and the next tree update finishes.
  const tree = ensureSyntaxTree(state, doc.length, PARSE_BUDGET_MS) ?? syntaxTree(state);
  tree.iterate({
    enter: (ref) => {
      const name = ref.name;
      const node = ref.node;
      const heading = /^ATXHeading(\d)$/.exec(name);
      if (heading !== null) {
        out.push(lineClass(`cm-lp-h cm-lp-h${heading[1]}`).range(doc.lineAt(node.from).from));
        if (!lineActive(ctx, node.from)) {
          for (const mark of children(node, "HeaderMark")) {
            // The opening mark takes its space; a closing "##" also takes the space before it.
            if (mark.from === node.from) hideMarkWithSpace(ctx, mark.from, mark.to);
            else ctx.out.push(hide.range(doc.sliceString(mark.from - 1, mark.from) === " " ? mark.from - 1 : mark.from, mark.to));
          }
        }
        return;
      }
      const setext = /^SetextHeading(\d)$/.exec(name);
      if (setext !== null) {
        const underline = children(node, "HeaderMark")[0];
        eachLine(ctx, node.from, underline?.from ?? node.to, (from) => {
          if (underline === undefined || from < doc.lineAt(underline.from).from) out.push(lineClass(`cm-lp-h cm-lp-h${setext[1]}`).range(from));
        });
        if (underline !== undefined) out.push(lineClass("cm-lp-setext").range(doc.lineAt(underline.from).from));
        return;
      }
      if (name in INLINE_STYLE) {
        out.push(Decoration.mark({ class: INLINE_STYLE[name]! }).range(node.from, node.to));
        const revealed = touches(ctx, node.from, node.to);
        for (const mark of children(node, INLINE_MARK[name]!)) out.push((revealed ? markMuted : hide).range(mark.from, mark.to));
        return name === "InlineCode" ? false : undefined;
      }
      if (name === "Link") {
        linkDecorations(ctx, node);
        return;
      }
      if (name === "Autolink" || (name === "URL" && node.parent?.name !== "Link" && node.parent?.name !== "Image" && node.parent?.name !== "Autolink")) {
        out.push(Decoration.mark({ class: "cm-lp-link cm-lp-link-inert" }).range(node.from, node.to));
        return false;
      }
      if (name === "Image") {
        if (!touches(ctx, node.from, node.to)) {
          const marks = children(node, "LinkMark");
          const alt = marks.length >= 2 ? doc.sliceString(marks[0]!.to, marks[1]!.from) : "";
          const url = node.getChild("URL");
          out.push(Decoration.replace({ widget: new ImageWidget(alt, url === null ? "" : doc.sliceString(url.from, url.to)) }).range(node.from, node.to));
        }
        return false;
      }
      if (name === "Blockquote") {
        eachLine(ctx, node.from, node.to, (from) => out.push(lineClass("cm-lp-quote").range(from)));
        return;
      }
      if (name === "QuoteMark") {
        if (!lineActive(ctx, node.from)) hideMarkWithSpace(ctx, node.from, node.to);
        else out.push(markMuted.range(node.from, node.to));
        return;
      }
      if (name === "ListMark") {
        listMarkDecorations(ctx, node);
        return;
      }
      if (name === "TaskMarker") {
        const checked = /x/i.test(doc.sliceString(node.from, node.to));
        if (!touches(ctx, node.from, node.to)) out.push(Decoration.replace({ widget: new CheckboxWidget(checked) }).range(node.from, node.to));
        if (checked) {
          const line = doc.lineAt(node.from);
          if (node.to < line.to) out.push(Decoration.mark({ class: "cm-lp-task-done" }).range(node.to, line.to));
        }
        return;
      }
      if (name === "HorizontalRule") {
        if (!lineActive(ctx, node.from)) out.push(Decoration.replace({ widget: new RuleWidget() }).range(node.from, node.to));
        return;
      }
      if (name === "FencedCode") {
        fenceDecorations(ctx, node);
        return false;
      }
      if (name === "CodeBlock") {
        eachLine(ctx, node.from, node.to, (from) => out.push(lineClass("cm-lp-codeblock").range(from)));
        return false;
      }
      if (name === "Table") {
        const first = doc.lineAt(node.from);
        const last = doc.lineAt(node.to);
        if (!touches(ctx, first.from, last.to)) {
          out.push(Decoration.replace({ widget: new TableWidget(doc.sliceString(first.from, last.to), ctx.config), block: true }).range(first.from, last.to));
        } else eachLine(ctx, first.from, last.to, (from) => out.push(lineClass("cm-lp-table-source").range(from)));
        return false;
      }
      if (name === "HTMLBlock" || name === "CommentBlock") {
        eachLine(ctx, node.from, node.to, (from) => out.push(lineClass("cm-lp-html").range(from)));
        return false;
      }
      if (name === "Escape") {
        if (!touches(ctx, node.from, node.to)) out.push(hide.range(node.from, node.from + 1));
        return;
      }
      return;
    },
  });
  return Decoration.set(out, true);
}

function linkDecorations(ctx: Ctx, node: TreeNode): void {
  const doc = ctx.state.doc;
  const marks = children(node, "LinkMark");
  const open = marks[0];
  const close = marks[1];
  if (open === undefined || close === undefined || open.from !== node.from) return;
  const url = node.getChild("URL");
  const href = url === null ? "" : doc.sliceString(url.from, url.to);
  const revealed = touches(ctx, node.from, node.to);
  if (close.from > open.to) {
    const attributes: Record<string, string> = { "data-href": href };
    if (href !== "") attributes["title"] = href;
    const target = href === "" ? null : classifyLink(href, ctx.config.documentPath);
    const opens = target !== null && (target.kind === "document" || target.kind === "anchor");
    ctx.out.push(Decoration.mark({ class: opens ? "cm-lp-link" : "cm-lp-link cm-lp-link-inert", attributes }).range(open.to, close.from));
  }
  if (revealed) {
    ctx.out.push(markMuted.range(open.from, open.to));
    if (close.from < node.to) ctx.out.push(markMuted.range(close.from, node.to));
  } else {
    ctx.out.push(hide.range(open.from, open.to));
    if (close.from < node.to) ctx.out.push(hide.range(close.from, node.to));
  }
}

function listMarkDecorations(ctx: Ctx, mark: TreeNode): void {
  const item = mark.parent;
  const list = item?.parent;
  if (item == null || list == null) return;
  const task = item.getChild("Task");
  const marker = task?.getChild("TaskMarker") ?? null;
  const bullet = list.name === "BulletList";
  const revealTo = marker !== null ? marker.to : mark.to;
  // Hanging indent: the item's depth sets its padding (classes, never a style from the document), and
  // the leading spaces that encode the depth hide unless the cursor sits in them.
  const line = ctx.state.doc.lineAt(mark.from);
  let depth = 0;
  for (let n: TreeNode | null = list; n !== null; n = n.parent) if (n.name === "BulletList" || n.name === "OrderedList") depth += 1;
  ctx.out.push(lineClass(`cm-lp-li cm-lp-li-d${Math.min(depth, 6)}${bullet ? "" : " cm-lp-li-ol"}`).range(line.from));
  const lead = ctx.state.doc.sliceString(line.from, mark.from);
  if (lead.length > 0 && /^[ \t]+$/.test(lead) && !touches(ctx, line.from, mark.from - 1)) ctx.out.push(hide.range(line.from, mark.from));
  if (touches(ctx, mark.from, revealTo)) {
    ctx.out.push(markMuted.range(mark.from, mark.to));
    return;
  }
  if (marker !== null && bullet) {
    // "- [ ] text" reads as a checkbox and its text; the bullet and its space go.
    hideMarkWithSpace(ctx, mark.from, mark.to);
    return;
  }
  if (bullet) ctx.out.push(Decoration.replace({ widget: new BulletWidget() }).range(mark.from, mark.to));
  else ctx.out.push(Decoration.mark({ class: "cm-lp-listnum" }).range(mark.from, mark.to));
}

function fenceDecorations(ctx: Ctx, node: TreeNode): void {
  const doc = ctx.state.doc;
  const first = doc.lineAt(node.from);
  const last = doc.lineAt(node.to);
  const revealed = touches(ctx, first.from, last.to);
  eachLine(ctx, first.from, last.to, (from, n) => {
    const edge = n === first.number ? " cm-lp-codeblock-first" : n === last.number ? " cm-lp-codeblock-last" : "";
    ctx.out.push(lineClass(`cm-lp-codeblock${edge}`).range(from));
  });
  const marks = children(node, "CodeMark");
  const info = node.getChild("CodeInfo");
  if (revealed) {
    for (const m of marks) ctx.out.push(markMuted.range(m.from, m.to));
    return;
  }
  const opening = marks[0];
  if (opening !== undefined) {
    const end = info !== null ? info.to : opening.to;
    ctx.out.push(Decoration.replace({ widget: new FenceLabelWidget(info !== null ? doc.sliceString(info.from, info.to) : "") }).range(opening.from, end));
  }
  const closing = marks.length > 1 ? marks[marks.length - 1]! : undefined;
  if (closing !== undefined && closing.from > (opening?.to ?? 0)) ctx.out.push(hide.range(closing.from, closing.to));
}

/** The Live Preview decorations of a state: pure, so tests check reveal rules without a DOM. */
export function livePreviewDecorations(state: EditorState, focused = true): DecorationSet {
  return buildDecorations({ state, focused, config: state.facet(configFacet), out: [] });
}

type FieldValue = { focused: boolean; decorations: DecorationSet };

const livePreviewField = StateField.define<FieldValue>({
  create: (state) => ({ focused: false, decorations: livePreviewDecorations(state, false) }),
  update(value, tr) {
    let focused = value.focused;
    for (const e of tr.effects) if (e.is(setFocused)) focused = e.value;
    const treeChanged = syntaxTree(tr.state) !== syntaxTree(tr.startState);
    if (!tr.docChanged && !tr.selection && !treeChanged && focused === value.focused) return value;
    return { focused, decorations: livePreviewDecorations(tr.state, focused) };
  },
  provide: (field) => EditorView.decorations.from(field, (v) => v.decorations),
});

/** Finds the heading whose slug is `slug` (a `#anchor` link) and moves the cursor there. */
function jumpToAnchor(view: EditorView, slug: string): boolean {
  let target: number | null = null;
  syntaxTree(view.state).iterate({
    enter: (ref) => {
      if (target !== null) return false;
      if (!/^(ATX|Setext)Heading\d$/.test(ref.name)) return;
      const line = view.state.doc.lineAt(ref.from);
      const text = line.text.replace(/^\s{0,3}#{1,6}\s*/, "").replace(/\s+#+\s*$/, "");
      if (slugify(text) === slug) target = line.from;
      return false;
    },
  });
  if (target === null) return false;
  view.dispatch({ selection: { anchor: target }, effects: EditorView.scrollIntoView(target, { y: "start" }) });
  return true;
}

const linkClicks = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || event.shiftKey || event.altKey) return false;
    const el = (event.target as HTMLElement | null)?.closest<HTMLElement>(".cm-lp-link[data-href]");
    if (el == null) return false;
    const href = el.dataset["href"] ?? "";
    const pos = view.posAtDOM(el);
    // A revealed link (the cursor is in it) is being edited: clicks only move the cursor.
    if (view.state.selection.ranges.some((r) => r.from <= pos + el.textContent!.length && r.to >= pos - 1) && view.hasFocus) return false;
    const config = view.state.facet(configFacet);
    const target = classifyLink(href, config.documentPath);
    if (target.kind === "document") { event.preventDefault(); config.onOpenDocument(target.path); return true; }
    if (target.kind === "anchor") { event.preventDefault(); return jumpToAnchor(view, target.slug); }
    return false;
  },
});

/** The Live Preview extension: GFM language, decorations, link clicks, and the focus tracking reveal rules need. */
export function livePreview(config: LivePreviewConfig): Extension {
  return [
    configFacet.of(config),
    livePreviewField,
    EditorView.focusChangeEffect.of((_state, focusing) => setFocused.of(focusing)),
    linkClicks,
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ class: "cm-lp-content", spellcheck: "true" }),
  ];
}
