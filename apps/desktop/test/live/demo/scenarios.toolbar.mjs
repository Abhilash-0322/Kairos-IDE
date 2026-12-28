// KAI-240: the window toolbar stays on one line, with nothing overlapping and no control lost, from
// 900 px up. Each scenario checks that in the page (a failed check fails the scenario) and takes a
// picture. Run: node apps/desktop/test/live/demo/screenshot.mjs --scenarios <this file> --out <folder>

const skipTour = { clickText: "Skip" };
const wait = (ms) => ({ eval: `new Promise((r) => setTimeout(r, ${ms}))` });
const openTask = [{ waitFor: ".sv-tile-head" }, { eval: `document.querySelector(".sv-tile-head").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }))` }, { waitFor: ".sv-back" }];
const inspector = { click: "[aria-label='Show inspector']" };
/** Wider text, as Linux's default font is. */
const wideFont = { eval: `(() => { const s = new CSSStyleSheet(); s.replaceSync(".shell-toolbar, .shell-toolbar * { letter-spacing: 0.07em; }"); document.adoptedStyleSheets = [...document.adoptedStyleSheets, s]; })()` };
/** Any size change refits; the font step above changes none. */
const nudge = { eval: `(() => { const bar = document.querySelector(".shell-toolbar"); bar.style.width = "50%"; return new Promise((r) => setTimeout(() => { bar.style.width = ""; setTimeout(r, 100); }, 100)); })()` };

const check = { eval: `(async () => {
  await new Promise((r) => setTimeout(r, 150));
  const bar = document.querySelector(".shell-toolbar");
  const shown = (el) => el !== null && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const parts = [...bar.querySelectorAll("button, .title, .sv-task, .sv-counts, .wb-experimental")].filter((el) => shown(el) && !el.closest(".fq-menu"));
  const name = (el) => (el.getAttribute("aria-label") ?? el.textContent).trim();
  const box = bar.getBoundingClientRect();
  const bad = [];
  for (const el of parts) {
    const r = el.getBoundingClientRect();
    if (r.left < box.left || r.right > box.right || r.top < box.top || r.bottom > box.bottom) bad.push(name(el) + " leaves the bar");
    const range = document.createRange(); range.selectNodeContents(el);
    if (new Set([...range.getClientRects()].filter((q) => q.width > 0 && q.height > 8).map((q) => Math.round((q.top + q.bottom) / 8))).size > 2) bad.push(name(el) + " wraps");
    for (const other of parts) {
      if (other === el || el.contains(other) || other.contains(el)) continue;
      const o = other.getBoundingClientRect();
      if (r.left < o.right - 0.5 && o.left < r.right - 0.5 && r.top < o.bottom && o.top < r.bottom) bad.push(name(el) + " overlaps " + name(other));
    }
  }
  const texts = parts.map(name);
  const more = bar.querySelector(".toolbar-more button");
  if (shown(more)) { more.click(); await new Promise((r) => setTimeout(r, 60)); texts.push(...[...bar.querySelectorAll(".fq-menu-label")].map((el) => el.textContent)); more.click(); await new Promise((r) => setTimeout(r, 60)); }
  const modes = bar.querySelector(".wb-mode-menu button");
  if (shown(modes)) { modes.click(); await new Promise((r) => setTimeout(r, 60)); texts.push(...[...bar.querySelectorAll(".fq-menu-label")].map((el) => el.textContent)); modes.click(); await new Promise((r) => setTimeout(r, 60)); }
  const has = (...any) => any.some((want) => texts.some((text) => text.startsWith(want)));
  if (!has("Hide queue", "Show queue")) bad.push("no queue toggle");
  if (!has("View options")) bad.push("no View menu");
  if (!has("Hide inspector", "Show inspector")) bad.push("no inspector toggle");
  if (!has("Work mode") && !(has("Review") && has("Prototype"))) bad.push("no mode switcher");
  if (!has("Process")) bad.push("no Process");
  if (!has("Reset layout")) bad.push("no Reset layout");
  if (!has("Walkthrough", "Replay the walkthrough")) bad.push("no walkthrough");
  if (bad.length > 0) throw new Error("toolbar [" + bar.dataset.fit + "]: " + bad.join("; "));
})()` };

/** Opens a toolbar menu: the bar leaves it alone, the first item keeps the focus and the arrow keys move it; the bar fits again once it closes. */
const menuKeys = (button) => ({ eval: `(async () => {
  const bar = document.querySelector(".shell-toolbar");
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  let fits = 0;
  const watch = new MutationObserver((list) => { fits += list.length; });
  watch.observe(bar, { attributes: true, attributeFilter: ["data-fit"] });
  bar.querySelector(${JSON.stringify(button)}).click();
  await pause(150);
  const items = [...bar.querySelectorAll(".fq-menu-item:not(:disabled)")];
  if (items.length < 2) throw new Error("the menu has " + items.length + " items to move between");
  if (document.activeElement !== items[0]) throw new Error("the first item lost the focus");
  if (fits > 0) throw new Error("the bar was fitted again while its menu was open");
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  await pause(50);
  if (document.activeElement !== items[1]) throw new Error("arrow down did not move the focus");
  bar.querySelector(${JSON.stringify(button)}).click();
  await pause(150);
  if (bar.querySelector(".fq-menu") !== null) throw new Error("the menu did not close");
  if (fits === 0) throw new Error("the bar was not fitted after its menu closed");
  watch.disconnect();
})()` });

const WIDTHS = [900, 1024, 1440];
const both = (name, steps, query = {}) => WIDTHS.flatMap((width) => ["dark", "light"].map((colorScheme) => (
  { name: `toolbar-${name}-${width}-${colorScheme}`, width, colorScheme, query: { fresh: 1, ...query }, steps: [skipTour, ...steps, wait(300), check] })));
const dark = (name, steps, query) => both(name, steps, query).filter((s) => s.colorScheme === "dark");

export const SCENARIOS = [
  ...both("tasks", []),
  ...both("task", openTask),
  ...both("review", [{ clickText: "Review" }]),
  ...dark("pill", openTask, { drain: 1 }),
  ...dark("inspector", [...openTask, inspector]),
  ...dark("wide-font", [...openTask, wideFont, nudge]),
  // The open inspector leaves the least room, so "⋯" holds both Reset layout and the walkthrough.
  ...["toolbar-more", "wb-mode-menu"].map((menu) => (
    { name: `toolbar-keys-${menu}-900-dark`, width: 900, colorScheme: "dark", query: { fresh: 1 }, steps: [skipTour, ...openTask, inspector, wait(300), menuKeys(`.${menu} button`), check] })),
  { name: "toolbar-menu-900-dark", width: 900, colorScheme: "dark", query: { fresh: 1 }, steps: [skipTour, ...openTask, wait(300), check, { click: ".toolbar-more button" }, { waitFor: ".toolbar-more .fq-menu" }] },
];
