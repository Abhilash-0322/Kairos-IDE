// KAI-122 lane G (criterion 9): the Evidence tab's sections and Focus Queue-style evidence links.
// classifyEvidence and evidenceLinks are pure; the panel test drives EvidencePanel against the
// fake bridge to check what opens where (file column, system browser, clipboard).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  EVIDENCE_DEPTH, SECTION_PAGE, classifyEvidence, evidenceFiles, evidenceLinks, evidenceSections, rawLinks, resolveEvidenceLink, taskDocuments,
} from "../dist/renderer/viewers/evidence.js";
import { EvidenceList, openEvidence } from "../dist/renderer/viewers/EvidencePanel.js";
import { mobileEvidenceSection } from "../dist/renderer/mobile/PlansScreen.js";

const file = (path, mtime = 1, size = 10) => ({ name: path.split("/").at(-1), path, kind: "file", size, mtime_ms: mtime });
const dir = (path, mtime = 1) => ({ name: path.split("/").at(-1), path, kind: "dir", size: null, mtime_ms: mtime });

test("classifyEvidence puts each file in one section by extension, then by test-named file or folder", () => {
  const cases = {
    // media anywhere, even inside a test folder
    "lane-e/after/e-review-1440-dark.png": "media", "before/x.JPG": "media", "ci/run.webm": "media", "shot.svg": "media",
    // logs, JUnit/XML, test-named data, screenshot manifests, files in a test or CI folder
    "ci-fast.log": "tests", "laneA/ci-fast.log": "tests", "junit.xml": "tests", "results/report.xml": "tests", "test-results.json": "tests",
    "lane-e/after/manifest.json": "tests", "ci/summary.txt": "tests", "gates/run-3.json": "tests", "smoke.txt": "tests", "e2e-output.csv": "tests",
    // reports: documents not named for tests
    "handoff.md": "reports", "reviews/lane5/review.md": "reports", "audit.pdf": "reports", "findings.html": "reports", "notes.txt": "reports",
    "ci/handoff.md": "reports", // a document in a CI folder is still a report
    // scripts and harnesses
    "lane-e/lane-e-scenarios.mjs": "scripts", "laneA/scan.mjs": "scripts", "repro.sh": "scripts", "probe.py": "scripts",
    // everything else
    "laneA/real-worktree-scan.json": "other", "dump.bin": "other", "Info.plist.xml": "other", "README": "other",
  };
  for (const [path, want] of Object.entries(cases)) assert.equal(classifyEvidence(path), want, path);
});

test("taskDocuments: data.md, plan.md, agent-log.md, then the root's other Markdown by name; nested and hidden files stay out", () => {
  const docs = taskDocuments([file("prompts.md"), file("agent-log.md"), file("links.md"), file("context.json"), file("plan.md"), file("data.md"), file(".hidden.md"), dir("evidence"), file("evidence/inner.md")]);
  assert.deepEqual(docs.map((d) => d.path), ["data.md", "plan.md", "agent-log.md", "links.md", "prompts.md"]);
  assert.ok(docs.every((d) => d.section === "task"));
});

test("evidenceFiles lists subfolders' files (not folder rows), grouped by folder in recorded order, and caps the depth", () => {
  const entries = [
    dir("evidence/lane-e"), dir("evidence/lane-e/after"), dir("evidence/lane-e/before"),
    file("evidence/lane-e/after/b.png", 5), file("evidence/lane-e/after/a.png", 5), file("evidence/lane-e/after/z.png", 2),
    file("evidence/lane-e/before/a.png", 1), file("evidence/top.log", 9), file("evidence/.DS_Store"), file("evidence/.git/x"),
    dir("evidence/a/b/c/d"), // at depth 4: its contents were not listed
  ];
  const rows = evidenceFiles(entries);
  assert.deepEqual(rows.map((r) => r.path), [
    "evidence/top.log", "evidence/lane-e/after/z.png", "evidence/lane-e/after/a.png", "evidence/lane-e/after/b.png", "evidence/lane-e/before/a.png", "evidence/a/b/c/d",
  ]);
  assert.deepEqual(rows.map((r) => r.folder), ["", "lane-e/after", "lane-e/after", "lane-e/after", "lane-e/before", "a/b/c"]);
  assert.equal(rows.at(-1).kind, "folder");
  assert.equal(rows.at(-1).section, "other");
  assert.equal(EVIDENCE_DEPTH, 4);
  // Paths relative to the listed folder are joined under evidence/.
  assert.deepEqual(evidenceFiles([file("x.md")]).map((r) => r.path), ["evidence/x.md"]);
});

test("rawLinks finds Markdown links and bare URLs in text, lists and tables, never in code", () => {
  const md = [
    "# Plan", "See [the PR](https://github.com/o/r/pull/12) and https://example.com/a.", "",
    "- [log](agent-log.md)", "- bare <https://auto.example/x>", "", "| a | b |", "|---|---|", "| [t](https://t.example/) | x |", "",
    "`https://code.example/span`", "", "```", "https://fence.example/", "[x](https://fence.example/2)", "```",
  ].join("\n");
  const hrefs = rawLinks(md).map((l) => l.href);
  assert.deepEqual(hrefs, ["https://github.com/o/r/pull/12", "https://example.com/a", "agent-log.md", "https://auto.example/x", "https://t.example/"]);
});

test("resolveEvidenceLink types links like FQ DashboardLink and refuses what cannot resolve", () => {
  const r = (href, source = "agent-log.md") => resolveEvidenceLink(href, source);
  assert.deepEqual(r("https://github.com/haelyra/Kairos-IDE/pull/7").type, "pr");
  assert.equal(r("https://github.com/haelyra/Kairos-IDE/pull/7").fallback, "haelyra/Kairos-IDE #7");
  assert.equal(r("https://github.com/o/r/commit/8b565b6a1234").type, "commit");
  assert.equal(r("https://github.com/o/r/commit/8b565b6a1234").fallback, "o/r @ 8b565b6a");
  assert.equal(r("https://github.com/o/r/issues/3").type, "issue");
  assert.equal(r("https://github.com/o/r/blob/main/x.md").type, "github");
  assert.equal(r("https://docs.rs/serde").type, "docs");
  assert.equal(r("https://developer.apple.com/documentation/swiftui").type, "docs");
  assert.equal(r("https://example.com/paper").type, "web");
  assert.deepEqual(r("evidence/lane-e/manifest.json").target, { kind: "file", path: "evidence/lane-e/manifest.json" });
  assert.deepEqual(r("../after/a.png", "evidence/lane-e/notes.md").target, { kind: "file", path: "evidence/after/a.png" });
  assert.deepEqual(r("./plan.md#next").target, { kind: "file", path: "plan.md" });
  assert.deepEqual(r("/Users/x/repo/Sources/A.swift").target, { kind: "path", path: "/Users/x/repo/Sources/A.swift" });
  assert.deepEqual(r("vscode://file/Users/x/a.ts").target, { kind: "path", path: "/Users/x/a.ts" });
  for (const bad of ["", "#heading", "mailto:a@b.c", "javascript:alert(1)", "data:text/html,x", "//evil.example/x", "../outside.md", "https://user:pw@host.example/", "https://", "a\u0000b", "evidence/.git/config"]) {
    assert.equal(r(bad), null, JSON.stringify(bad));
  }
});

test("evidenceLinks: links.md first, one link per URL (first label wins), labels required, listed task documents not repeated", () => {
  const docs = new Map([
    ["agent-log.md", "Research: [Dockview tabs](https://dockview.dev/docs/core/groups/tabs) and https://github.com/o/r/pull/9.\n[again](https://example.com/a)"],
    ["plan.md", "- [Agent log](agent-log.md)\n- [Task data](data.md)\n- [Prompts](prompts.md)\n- [Example](https://example.com/a)\n- [self](plan.md)"],
    ["links.md", "- [Why sections](https://example.com/a)\n- [](https://github.com/o/r/commit/abcdef123456)\n- [https://bare.example/](https://bare.example/)"],
    ["data.md", "No links."],
  ]);
  const links = evidenceLinks(docs, ["data.md", "plan.md", "agent-log.md"]);
  assert.deepEqual(links.map((l) => [l.label, l.type, l.source]), [
    ["Why sections", "web", "links.md"],
    ["o/r @ abcdef12", "commit", "links.md"], // empty label: derived from the URL
    ["bare.example", "web", "links.md"], // label equal to the URL: derived
    ["Prompts", "file", "plan.md"], // agent-log.md and data.md are listed above, so not repeated
    ["Dockview tabs", "docs", "agent-log.md"],
    ["o/r #9", "pr", "agent-log.md"],
  ]);
  assert.ok(links.every((l) => l.section === "links" && l.label !== ""));
});

test("evidenceSections hides empty sections and keeps the section order", () => {
  const sections = evidenceSections(
    [file("data.md"), file("plan.md")],
    [file("evidence/shot.png"), file("evidence/ci.log"), file("evidence/run.mjs"), file("evidence/blob.bin"), file("evidence/handoff.md")],
    new Map([["plan.md", "[ref](https://example.com/r)"]]),
  );
  assert.deepEqual(sections.map((s) => s.label), ["Task documents", "Links", "Test results", "Reports", "Screenshots and media", "Scripts", "Other"]);
  assert.deepEqual(evidenceSections([], []), []);
  assert.deepEqual(evidenceSections([file("plan.md")], [file("evidence/a.png")]).map((s) => s.id), ["task", "media"]);
});

test("a large section shows SECTION_PAGE rows, folder subheadings, and a Show more button", () => {
  const shots = Array.from({ length: 300 }, (_, n) => file(`evidence/lane-${n % 3}/after/s-${String(n).padStart(3, "0")}.png`, n));
  const sections = evidenceSections([file("data.md")], shots);
  const media = sections.find((s) => s.id === "media");
  assert.equal(media.items.length, 300);
  const html = renderToStaticMarkup(createElement(EvidenceList, { sections, onOpen: () => {} }));
  assert.equal((html.match(/class="viewer-ev-row"/g) ?? []).length, 1 + SECTION_PAGE);
  assert.match(html, /Screenshots and media <span class="viewer-ev-count">300<\/span>/);
  assert.match(html, /evidence\/lane-0\/after\//);
  assert.match(html, new RegExp(`Show ${SECTION_PAGE} more \\(${300 - SECTION_PAGE} not shown\\)`));
});

test("link rows carry their type icon label and source, and say where a click goes", () => {
  const sections = evidenceSections([file("plan.md")], [], new Map([["plan.md", "[PR](https://github.com/o/r/pull/1) [abs](/Users/x/a.swift) [f](evidence/x.md)"]]));
  const html = renderToStaticMarkup(createElement(EvidenceList, { sections, onOpen: () => {} }));
  assert.match(html, /Pull request · plan\.md/);
  assert.match(html, /Open in browser: https:\/\/github\.com\/o\/r\/pull\/1/);
  assert.match(html, /Local path · plan\.md/);
  assert.match(html, /Copy path: \/Users\/x\/a\.swift/);
  assert.match(html, /Task file · plan\.md/);
});

test("the phone's draft evidence uses the desktop sections (mobile parity)", () => {
  const items = [
    { label: "Task data", path: "tasks/KAI-097/data.md", kind: "data" },
    { label: "Parity test output", path: "evidence/mobile-parity.txt", kind: "file" },
    { label: "iPhone screenshot", path: "evidence/iphone-home.png", kind: "file" },
    { label: "Master plan M12", path: "docs/technical-design-master-plan.md#m12", kind: "link" },
  ];
  assert.deepEqual(items.map(mobileEvidenceSection), ["task", "reports", "media", "links"]);
});

test("openEvidence: files and file links open in the file column, web links in the browser, refusals and paths copy", async () => {
  const root = { kind: "task", task_id: "t1" };
  const calls = [];
  const intents = { openDocument: (r, path) => calls.push(["doc", r.task_id, path]), openFiles: (r, title) => calls.push(["files", r.task_id, title]) };
  const copy = (text) => calls.push(["copy", text]);
  const opened = [];
  const shell = { openExternal: async (url) => { opened.push(url); if (url.includes("refused")) throw Object.assign(new Error("denied"), { code: "E_IPC_DENIED" }); } };
  const [docs, links] = evidenceSections([file("plan.md")], [], new Map([["plan.md", "[a](https://ok.example/) [b](https://refused.example/) [c](evidence/x.md) [d](/Users/x/a.swift)"]]));
  const [ok, refused, fileLink, path] = links.items;
  openEvidence(docs.items[0], { root, intents, shell, copy });
  openEvidence(evidenceFiles([dir("evidence/a/b/c/d")])[0], { root, intents, shell, copy });
  openEvidence(fileLink, { root, intents, shell, copy });
  openEvidence(path, { root, intents, shell, copy });
  openEvidence(ok, { root, intents, shell, copy });
  openEvidence(refused, { root, intents, shell, copy });
  openEvidence(ok, { root, intents, shell: undefined, copy });
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(opened, ["https://ok.example/", "https://refused.example/"]);
  assert.deepEqual(calls, [
    ["doc", "t1", "plan.md"], ["files", "t1", "Task files"], ["doc", "t1", "evidence/x.md"], ["copy", "/Users/x/a.swift"],
    ["copy", "https://ok.example/"], // no shell (the phone, the demo): copied
    ["copy", "https://refused.example/"], // the shell refused it: copied
  ]);
});
