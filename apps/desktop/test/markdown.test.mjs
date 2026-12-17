// KAI-091 Lane 4, M18 Markdown renderer: the parser's block and inline
// coverage, the link policy, and XSS cases. Rendering goes through
// renderToStaticMarkup, so the assertions read the exact HTML React emits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseInline, parseMarkdown, parseMarkdownMetered } from "../dist/renderer/viewers/md-parser.js";
import { MarkdownView, markdownElements } from "../dist/renderer/viewers/MarkdownView.js";
import { classifyLink } from "../dist/renderer/viewers/links.js";

const html = (source, documentPath = "plan.md") => renderToStaticMarkup(createElement(MarkdownView, { source, documentPath, onOpenDocument: () => {} }));

test("headings: ATX levels, closing hashes, setext, and anchors", () => {
  const out = html("# One\n## Two ##\n###### Six\n#NoSpace\n\nTitle\n=====\nSub\n---\n\n# One");
  assert.match(out, /<h1 data-anchor="one">One<\/h1>/);
  assert.match(out, /<h2 data-anchor="two">Two<\/h2>/);
  assert.match(out, /<h6 data-anchor="six">Six<\/h6>/);
  assert.match(out, /<p>#NoSpace<\/p>/, "a hash without a space is text");
  assert.match(out, /<h1 data-anchor="title">Title<\/h1>/);
  assert.match(out, /<h2 data-anchor="sub">Sub<\/h2>/);
  assert.match(out, /<h1 data-anchor="one-1">One<\/h1>/, "duplicate slugs get a suffix");
});

test("paragraphs, soft and hard breaks", () => {
  const out = html("line one\nline two\n\nhard  \nbreak\\\nagain");
  assert.match(out, /<p>line one line two<\/p>/);
  assert.match(out, /<p>hard<br\/>break<br\/>again<\/p>/);
});

test("emphasis, strong, strikethrough, intraword underscores, and literal stars", () => {
  const out = html("*em* _em_ **strong** __strong__ ***both*** ~~gone~~ snake_case_name 2 * 3 * 4 **a *b* c**");
  assert.match(out, /<em>em<\/em> <em>em<\/em> <strong>strong<\/strong> <strong>strong<\/strong> <strong><em>both<\/em><\/strong> <del>gone<\/del>/);
  assert.match(out, /snake_case_name 2 \* 3 \* 4/);
  assert.match(out, /<strong>a <em>b<\/em> c<\/strong>/);
});

test("inline code keeps its content literal, including Markdown and HTML", () => {
  const out = html("Use `**not bold**` and ``a ` tick`` and `<b>x</b>`.");
  assert.match(out, /<code class="viewer-md-code">\*\*not bold\*\*<\/code>/);
  assert.match(out, /<code class="viewer-md-code">a ` tick<\/code>/);
  assert.match(out, /<code class="viewer-md-code">&lt;b&gt;x&lt;\/b&gt;<\/code>/);
});

test("fenced and indented code blocks", () => {
  const out = html("```ts\nconst a = 1 < 2;\n**x**\n```\n\n~~~\ntilde\n~~~\n\n    indented\n    code\n\nafter");
  assert.match(out, /<pre class="viewer-md-pre" data-lang="ts"><code>const a = 1 &lt; 2;\n\*\*x\*\*<\/code><\/pre>/);
  assert.match(out, /<pre class="viewer-md-pre"><code>tilde<\/code><\/pre>/);
  assert.match(out, /<pre class="viewer-md-pre"><code>indented\ncode<\/code><\/pre>/);
  assert.match(out, /<p>after<\/p>/);
  // An unclosed fence runs to the end of the document.
  assert.match(html("```\nopen"), /<code>open<\/code>/);
});

test("lists: bullets, ordered with start, nesting, tight and loose", () => {
  const out = html("- one\n- two\n  - nested a\n  - nested b\n    1. deep\n- three\n\n3. c\n4. d");
  assert.match(out, /<ul><li>one<\/li><li>two<ul><li>nested a<\/li><li>nested b<ol><li>deep<\/li><\/ol><\/li><\/ul><\/li><li>three<\/li><\/ul>/);
  assert.match(out, /<ol start="3"><li>c<\/li><li>d<\/li><\/ol>/);
  const loose = html("- a\n\n- b");
  assert.match(loose, /<ul><li><p>a<\/p><\/li><li><p>b<\/p><\/li><\/ul>/);
  const multi = html("1. first\n\n   more about first\n2. second");
  assert.match(multi, /<li><p>first<\/p><p>more about first<\/p><\/li>/);
});

test("task lists render disabled checkboxes", () => {
  const out = html("- [ ] todo\n- [x] done\n- [X] also done\n- [] not a task");
  assert.match(out, /<li class="viewer-md-task"><input type="checkbox" disabled="" readOnly="" aria-label="not done"\/>todo<\/li>/);
  assert.equal((out.match(/checked=""/g) ?? []).length, 2);
  assert.match(out, /<li>\[\] not a task<\/li>/);
});

test("tables with alignment, escaped pipes, and ragged rows", () => {
  const out = html("| Name | Count | Note |\n|:---|---:|:---:|\n| a | 1 | x \\| y |\n| b |\n\nafter");
  assert.match(out, /<th class="viewer-md-align-left">Name<\/th><th class="viewer-md-align-right">Count<\/th><th class="viewer-md-align-center">Note<\/th>/);
  assert.match(out, /<td class="viewer-md-align-center">x \| y<\/td>/);
  assert.match(out, /<tr><td class="viewer-md-align-left">b<\/td><td class="viewer-md-align-right"><\/td><td class="viewer-md-align-center"><\/td><\/tr>/);
  assert.match(out, /<p>after<\/p>/);
  assert.doesNotMatch(html("a | b\nnot a delimiter"), /<table/);
});

test("blockquotes nest and contain other blocks; rules render", () => {
  const out = html("> quote\n> - item\n>\n> > inner\n\n---\n***\n");
  assert.match(out, /<blockquote><p>quote<\/p><ul><li>item<\/li><\/ul><blockquote><p>inner<\/p><\/blockquote><\/blockquote>/);
  assert.equal((out.match(/<hr\/>/g) ?? []).length, 2);
});

test("relative .md links open through openDocument; others are inert with the URL shown", () => {
  const opened = [];
  const elements = markdownElements("[Data](data.md) [Up](../x.md) [Site](https://example.com/a) [Img file](diagram.png)", "evidence/report.md", (p) => opened.push(p));
  const out = renderToStaticMarkup(createElement("div", null, elements));
  // Click every link button in the element tree.
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node === null || typeof node !== "object" || node.props === undefined) return;
    if (node.type === "button" && node.props.className === "viewer-md-link") node.props.onClick({ currentTarget: null });
    walk(node.props.children);
  };
  walk(elements);
  assert.deepEqual(opened, ["evidence/data.md", "x.md"]);
  assert.match(out, /<button type="button" class="viewer-md-link" title="evidence\/data.md">Data<\/button>/);
  assert.match(out, /<button type="button" class="viewer-md-link" title="x.md">Up<\/button>/);
  assert.match(out, /<span class="viewer-md-inert" title="https:\/\/example.com\/a">Site <span class="viewer-md-url">\(https:\/\/example.com\/a\)<\/span><\/span>/);
  assert.match(out, /<span class="viewer-md-inert" title="diagram.png">Img file <span class="viewer-md-url">\(diagram.png\)<\/span><\/span>/);
  assert.doesNotMatch(out, /<[^>]*\shref=/, "no link ever carries an href");
});

test("link classification resolves relative Markdown and refuses everything else", () => {
  assert.deepEqual(classifyLink("data.md", "plan.md"), { kind: "document", path: "data.md", fragment: null });
  assert.deepEqual(classifyLink("./refs/B3.md#Section", "evidence/a.md"), { kind: "document", path: "evidence/refs/B3.md", fragment: "section" });
  assert.deepEqual(classifyLink("../plan.md", "evidence/a.md"), { kind: "document", path: "plan.md", fragment: null });
  assert.deepEqual(classifyLink("my%20notes.md", "plan.md"), { kind: "document", path: "my notes.md", fragment: null });
  assert.deepEqual(classifyLink("#next-step", "plan.md"), { kind: "anchor", slug: "next-step" });
  for (const href of ["../../etc/passwd.md", "../outside.md", "/Users/me/plan.md", "//evil.example/x.md", "file:///etc/x.md", "javascript:alert(1)//x.md",
    "https://example.com/a.md", "data:text/html,x.md", "a\\b.md", ".git/x.md", "notes.txt", "", "%zz.md", "java\nscript:x.md", "mailto:a@b.c"]) {
    assert.equal(classifyLink(href, "plan.md").kind, "inert", href);
  }
});

test("anchor links scroll within the document and reference links resolve", () => {
  const out = html("[Go](#steps) and [ref][r] and [r] and [missing][nope]\n\n## Steps\n\n[r]: ./data.md \"Data file\"");
  assert.match(out, /<button type="button" class="viewer-md-link" title="#steps">Go<\/button>/);
  assert.equal((out.match(/title="data.md"/g) ?? []).length, 2);
  assert.match(out, /\[missing\]\[nope\]/);
  assert.doesNotMatch(out, /\[r\]:/, "definitions are not rendered");
});

test("autolinks stay inert and show their URL once", () => {
  const out = html("See <https://example.com/x> or <me@example.com>.");
  assert.match(out, /<span class="viewer-md-inert" title="https:\/\/example.com\/x">https:\/\/example.com\/x<\/span>/);
  assert.match(out, /<span class="viewer-md-inert" title="mailto:me@example.com">me@example.com <span class="viewer-md-url">\(mailto:me@example.com\)<\/span><\/span>/);
});

test("entities decode to text and are escaped again on output", () => {
  const out = html("AT&amp;T &lt;tag&gt; &#169; &#x1F600; &bogus; &#0;");
  assert.match(out, /AT&amp;T &lt;tag&gt; © 😀 &amp;bogus; �/);
});

// XSS cases: document content never becomes markup, a URL, or an attribute
// that executes. The only attributes the renderer sets are fixed class names,
// computed slugs, titles (escaped text), and checkbox state.
test("XSS: raw HTML and script tags render as text", () => {
  const out = html("<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\nInline <b onclick=\"x()\">bold</b> <iframe src=\"javascript:alert(1)\"></iframe>");
  assert.doesNotMatch(out, /<script/i);
  assert.doesNotMatch(out, /<img/i);
  assert.doesNotMatch(out, /<iframe/i);
  assert.doesNotMatch(out, /<b /i);
  assert.doesNotMatch(out, /<[^>]*\son[a-z]+=/i, "no event handler attribute");
  assert.match(out, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test("XSS: javascript:, data:, and vbscript: links and images never become href or src", () => {
  const source = [
    "[click](javascript:alert(1))",
    "[click2](JaVaScRiPt:alert(1))",
    "[c3]( javascript:alert(1) )",
    "[c4](<javascript:alert(1)>)",
    "[c5](data:text/html;base64,PHNjcmlwdD4=)",
    "[c6](vbscript:msgbox(1))",
    "![img](javascript:alert(1))",
    "![img2](https://evil.example/pixel.png)",
    "<javascript:alert(1)>",
    "[ref]\n\n[ref]: javascript:alert(1)",
  ].join("\n\n");
  const out = html(source);
  assert.doesNotMatch(out, /<[^>]*\shref=/i);
  assert.doesNotMatch(out, /<[^>]*\ssrc=/i);
  assert.doesNotMatch(out, /<a[\s>]/i);
  assert.doesNotMatch(out, /<img/i);
  assert.doesNotMatch(out, /<button[^>]*>click/i, "a javascript link is not clickable");
  assert.match(out, /\(javascript:alert\(1\)\)/, "the URL is shown as text");
  assert.match(out, /\[image: img2\]/);
});

test("XSS: attribute injection through titles, languages, and headings stays escaped", () => {
  const out = html("[x](https://a.example \"t\\\" onmouseover=\\\"alert(1)\")\n\n```js\" onload=\"alert(1)\ncode\n```\n\n# Head\" onclick=\"x");
  assert.doesNotMatch(out, /<[^>]*\son[a-z]+=/i);
  assert.match(out, /data-lang="js&quot;"/);
  assert.match(out, /data-anchor="head-onclickx"/);
});

test("pathological input parses without throwing or hanging", () => {
  const deep = `${"> ".repeat(200)}quote\n${"- ".repeat(200)}list\n${"[".repeat(2000)}x${"]".repeat(2000)}\n${"*".repeat(5000)}\n${"`".repeat(3000)}`;
  const started = performance.now();
  const blocks = parseMarkdown(deep);
  assert.ok(Array.isArray(blocks));
  assert.ok(performance.now() - started < 5_000, "parse finishes promptly");
  assert.ok(renderToStaticMarkup(createElement(MarkdownView, { source: deep, documentPath: "plan.md" })).length > 0);
  assert.deepEqual(parseMarkdown(""), []);
  assert.deepEqual(parseInline("plain"), [{ t: "text", v: "plain" }]);
});

test("a realistic plan renders its structure", () => {
  const plan = "# KAI-091 plan\n\n**Goal:** ship the IDE.\n\n## Success criteria\n\n1. Workbench\n   - [x] host\n   - [ ] modes\n2. Viewers\n\n| Lane | Owner |\n|---|---|\n| 4 | workbench |\n\n> Note: see [data](data.md).\n";
  const out = html(plan);
  assert.match(out, /<h1 data-anchor="kai-091-plan">KAI-091 plan<\/h1>/);
  assert.match(out, /<p><strong>Goal:<\/strong> ship the IDE.<\/p>/);
  assert.match(out, /<ol><li>Workbench<ul><li class="viewer-md-task">/);
  assert.match(out, /<table class="viewer-md-table">/);
  assert.match(out, /<blockquote><p>Note: see <button type="button" class="viewer-md-link" title="data.md">data<\/button>.<\/p><\/blockquote>/);
});

// Review of 260f463: inline emphasis rescanned to the paragraph end per opener
// (cubic: 20 s at 10 KB), and several block regexes backtracked
// quadratically on long whitespace (4 s at 100 KB). These tests count parser
// work instead of timing it, so machine load cannot fail them (project rule:
// load timing is not a bug signal). A superlinear parser fails both checks:
// work per character stays under a constant, and 10x the input costs under
// 15x the work (linear is 10x; quadratic would be 100x).
const ADVERSARIAL = (N) => ({
  starBracket: "*[a ".repeat(N / 4),
  paraSpaces: "a" + " ".repeat(N) + "b",
  atxSpaces: "# x" + " ".repeat(N) + "y",
  refdefSpaces: "[a]:" + " ".repeat(N) + "!",
  tableDelimSpaces: "a|b\n-" + " ".repeat(N) + "x",
  hrSpaces: "---" + " ".repeat(N) + "x",
  shortLines: "a  \n".repeat(N / 4),
  starOpeners: "*a ".repeat(N / 3),
  underscoreOpeners: "_a ".repeat(N / 3),
  brackets: "[".repeat(N),
  bracketsText: "[a ".repeat(N / 3),
  tildes: "~~a ".repeat(N / 4),
  backticks: (() => { let s = ""; let k = 1; while (s.length < N) { s += "`".repeat(k) + " "; k += 1; } return s; })(),
  mixed: "*[`a ".repeat(N / 5),
  multiline: "*[`a\n".repeat(N / 5),
  starsBrackets: "*a [b](c ".repeat(N / 9),
  linkOpen: "[a](".repeat(N / 4),
  linkTitles: "[a](b \"".repeat(N / 7),
  angleDest: "[a](<".repeat(N / 5),
  refPairs: "[a][".repeat(N / 4),
  nestedStars: "*".repeat(N),
  emphLinks: "*a [x](y) ".repeat(N / 10),
  lt: "<a".repeat(N / 2),
  quotes: "> ".repeat(N / 2),
  quoteLazy: ">a\n".repeat(N / 3),
  // Many matched pairs: every closer lookup must stay cheap as the text grows.
  emphPairs: "*a* ".repeat(N / 4),
  intraword: "a*b ".repeat(N / 4),
  underscorePairs: "_a_ ".repeat(N / 4),
  strongPairs: "**a** ".repeat(N / 6),
  strikePairs: "~~a~~ ".repeat(N / 6),
});
/** Measured worst case is 205 steps per character (24 nested quote levels); quadratic at 100 KB would be ~100,000. */
const STEPS_PER_CHAR = 300;
const MAX_GROWTH = 15;

test("adversarial inputs cost linear parser work at 10 KB and 100 KB", () => {
  const small = ADVERSARIAL(10_000);
  const large = ADVERSARIAL(100_000);
  const failures = [];
  for (const name of Object.keys(small)) {
    const s10 = parseMarkdownMetered(small[name]).steps;
    const s100 = parseMarkdownMetered(large[name]).steps;
    if (s10 > STEPS_PER_CHAR * small[name].length) failures.push(`${name} @10 KB: ${s10} steps for ${small[name].length} chars`);
    if (s100 > STEPS_PER_CHAR * large[name].length) failures.push(`${name} @100 KB: ${s100} steps for ${large[name].length} chars`);
    if (s100 / s10 >= MAX_GROWTH) failures.push(`${name}: 10x input cost ${(s100 / s10).toFixed(1)}x work`);
  }
  assert.deepEqual(failures, []);
});

test("adversarial 100 KB inputs finish within a loose 2 s sanity bound", () => {
  // Not a performance gate (the step test above is): this only catches a hang.
  const slow = [];
  for (const [name, source] of Object.entries(ADVERSARIAL(100_000))) {
    const started = performance.now();
    parseMarkdown(source);
    const ms = performance.now() - started;
    if (ms >= 2_000) slow.push(`${name}: ${ms.toFixed(0)} ms`);
  }
  assert.deepEqual(slow, []);
});

test("an ordinary 100 KB document stays within its budget and renders fully", () => {
  const unit = "# Step\n\n- [x] done **bold** and [link](data.md)\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\ncode\n```\n";
  const source = unit.repeat(Math.ceil(100_000 / unit.length));
  const { blocks, steps } = parseMarkdownMetered(source);
  assert.ok(steps < 20 * source.length, `${steps} steps`);
  const last = blocks.at(-1);
  assert.equal(last.t, "code");
  const list = blocks.at(-3);
  assert.equal(list.t, "list");
  const inline = list.items[0].c[0].c;
  assert.ok(inline.some((n) => n.t === "strong") && inline.some((n) => n.t === "link"), "the last list item still parses emphasis and links");
});

test("an exhausted inline budget degrades the rest to plain text", () => {
  // A budget smaller than the text is spent by indexing; nested parts come back plain.
  const budget = { left: 20 };
  assert.deepEqual(parseInline("*aaaaaaaaaaaaaaaaaaaaaaaa*", new Map(), 0, budget), [{ t: "em", c: [{ t: "text", v: "aaaaaaaaaaaaaaaaaaaaaaaa" }] }]);
  assert.ok(budget.left <= 0);
  const spent = { left: 0 };
  assert.deepEqual(parseInline("*a* [b](c.md)", new Map(), 0, spent), [{ t: "text", v: "*a* [b](c.md)" }]);
});

test("the linear line parsers keep the old behavior", () => {
  assert.match(html("## Two ##\n# Hash#tag\n### ###\n# a \\#"), /<h2 data-anchor="two">Two<\/h2><h1 data-anchor="hashtag">Hash#tag<\/h1><h3 data-anchor=""><\/h3>/);
  assert.equal((html("- - -\n\n* * *\n\n___\n\n--").match(/<hr\/>/g) ?? []).length, 3);
  assert.match(html("| a | b |\n| :-: | --: |\n| 1 | 2 |"), /<th class="viewer-md-align-center">a<\/th><th class="viewer-md-align-right">b<\/th>/);
  assert.doesNotMatch(html("a | b\n- x | -"), /<table/);
  const refs = html("[one] [two] [three] [four]\n\n[one]: a.md\n[two]: <b.md> 'Bee'\n[three]: c.md (See)\n  [four]: d.md \"trailing\" junk");
  assert.equal((refs.match(/class="viewer-md-link"/g) ?? []).length, 3);
  assert.match(refs, /\[four\]/);
  assert.match(html("text   \nnext"), /<p>text<br\/>next<\/p>/);
  assert.match(html("trailing   "), /<p>trailing<\/p>/);
});

test("emphasis and links still nest after the index rewrite", () => {
  assert.match(html("*a [b *c*](d.md) e*"), /<em>a <button type="button" class="viewer-md-link" title="d.md">b <em>c<\/em><\/button> e<\/em>/);
  assert.match(html("**x `*y*` z**"), /<strong>x <code class="viewer-md-code">\*y\*<\/code> z<\/strong>/);
  assert.match(html("*not [closed* here](x)"), /\*not /);
  assert.match(html("[a [nested] b](n.md)"), /title="n.md">a \[nested\] b</);
  assert.match(html("[x][y]\n\n[y]: y.md"), /title="y.md">x</);
});
