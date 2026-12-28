// KAI-240: which parts the window toolbar gives up, in which order, and that each control it hides
// is in the "⋯" menu. The measuring runs in a browser: live/demo/scenarios.toolbar.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FIT_STEPS, stepsToFit } from "../dist/renderer/shell/toolbar-fit.js";
import { ToolbarMore, toolbarMoreItems } from "../dist/renderer/shell/ToolbarMore.js";
import { ModeSwitcher } from "../dist/renderer/workbench/Workbench.js";

test("the bar takes the fewest steps that fit, in order, and every step when none is enough", () => {
  assert.deepEqual(stepsToFit(() => true), []);
  assert.deepEqual(stepsToFit((steps) => steps.length >= 2), ["tag", "reset"]);
  assert.deepEqual(stepsToFit(() => false), FIT_STEPS);
  const width = { tag: 80, reset: 60, title: 70, help: 35, counts: 160, modes: 180, pills: 0, compact: 0 };
  const need = (over) => (steps) => steps.reduce((n, s) => n + width[s], 0) >= over;
  assert.deepEqual(stepsToFit(need(320)), ["tag", "reset", "title", "counts"], "giving up the counts leaves room for the walkthrough");
});

test("the ⋯ menu lists exactly the hidden controls, and each still works", () => {
  const ran = [];
  const actions = { onReset: () => ran.push("reset"), onTour: () => ran.push("tour") };
  const labels = (hidden, counts = "", a = actions) => toolbarMoreItems(hidden, counts, a).map((i) => i.label);
  assert.deepEqual(labels([]), []);
  assert.deepEqual(labels(["tag", "reset", "title"]), ["Reset layout"]);
  assert.deepEqual(labels(FIT_STEPS, "2 agents · 2 live"), ["2 agents · 2 live", "Reset layout", "Replay the walkthrough"]);
  assert.deepEqual(labels(["counts"], ""), [], "Review has no counts");
  for (const item of toolbarMoreItems(FIT_STEPS, "", actions)) item.onSelect();
  assert.deepEqual(ran, ["reset", "tour"]);
  assert.match(renderToStaticMarkup(createElement(ToolbarMore, actions)), /class="toolbar-more"><button[^>]*aria-label="More toolbar actions"/);
});

test("the mode switcher also renders as one menu button that keeps the waiting count", () => {
  const html = renderToStaticMarkup(createElement(ModeSwitcher, { mode: "review", onMode: () => {}, onReset: () => {}, badges: { prototype: 2 } }));
  assert.match(html, /class="wb-mode-menu"><button[^>]*aria-label="Work mode: Review"[^>]*>Review ▾<span class="wb-mode-badge" aria-label="2 waiting on you">2<\/span>/);
});

/** The switcher's radios as [label, checked], and the narrow bar's menu button. */
function switcher(props) {
  const html = renderToStaticMarkup(createElement(ModeSwitcher, { mode: "prototype", onMode: () => {}, onReset: () => {}, onProcess: () => {}, ...props }));
  const group = /role="radiogroup"[^>]*>(.*?)<\/span><span class="wb-mode-menu">/.exec(html)[1];
  const radios = [...group.matchAll(/role="radio"[^>]*aria-checked="(true|false)"[^>]*>([^<]+)/g)].map((m) => [m[2], m[1] === "true"]);
  return { html, group, radios, menu: /aria-label="Work mode: ([^"]+)"/.exec(html)[1] };
}

test("KAI-353: Process is the fourth choice of the one mode control, with its tooltip and Experimental tag", () => {
  const { group, radios, html, menu } = switcher({ processActive: false });
  assert.deepEqual(radios, [["Supervise", false], ["Review", false], ["Prototype", true], ["Process", false]]);
  assert.match(group, /title="Open the Process view[^"]*"[^>]*>Process<span class="wb-experimental">Experimental<\/span>/);
  assert.equal(html.match(/>Process</g).length, 1, "no second Process button beside the control");
  assert.equal(menu, "Prototype");
});

test("KAI-353: while Process is open it alone is marked, in the control and in the narrow bar's menu button", () => {
  for (const mode of ["supervise", "review", "prototype"]) {
    const { radios, menu } = switcher({ mode, processActive: true });
    assert.deepEqual(radios.filter(([, on]) => on), [["Process", true]], mode);
    assert.equal(menu, "Process");
  }
});
