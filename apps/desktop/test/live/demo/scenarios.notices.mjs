// KAI-240: why messages do not reach an agent shows over its terminal in Supervise and on the phone, and
// the terminal keeps its size, so the agent never sees a resize. A failed check fails the scenario.
// Run: node apps/desktop/test/live/demo/screenshot.mjs --scenarios <this file> --out <folder>

const WAITING = { messages_waiting: { count: 1, text: "A message is waiting for this agent, because its input box holds text that was not sent. Send or clear that text, and Kairos delivers the message." } };
const HOOKS = { hooks_off: { messages: "none", text: "This agent cannot receive messages or scheduled prompts, because other accounts can change ~/.local: run `chmod go-w ~/.local`, then restart the agent.", command: "chmod go-w ~/.local" } };

/** Sets the notices on every agent, with the terminals' sizes compared before and after, and with the line opened. */
const check = (notices, { open = false } = {}) => ({ eval: `(async () => {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const { daemon, ids } = window.__kairosDemo;
  const sizes = () => JSON.stringify([...document.querySelectorAll(".terminal-container")].map((el) => { const b = el.getBoundingClientRect(); return [b.x, b.y, b.width, b.height]; }));
  const resizes = () => daemon.requestCounts()["terminal.resize"] ?? 0;
  const boxes = [...document.querySelectorAll(".terminal-container")].filter((el) => el.getBoundingClientRect().height > 0);
  if (boxes.length === 0) throw new Error("no terminal is shown");
  await pause(600);
  const before = [sizes(), resizes()];
  for (const id of Object.values(ids.agents)) daemon.setNotices(id, ${JSON.stringify(notices)});
  await pause(800);
  const lines = [...document.querySelectorAll(".agent-notice-lines")];
  if (lines.length !== boxes.length) throw new Error(lines.length + " notices over " + boxes.length + " terminals");
  for (const line of lines) {
    const b = line.getBoundingClientRect(), t = line.closest(".terminal-wrap").getBoundingClientRect();
    if (b.width < t.width - 1 || b.top < t.top - 1 || b.right > t.right + 1 || b.height > ${Object.keys(notices).length} * 24 + 4) throw new Error("the line is not one row across the terminal's top: " + JSON.stringify(b));
    const button = line.querySelector("button"), at = button.getBoundingClientRect();
    if (document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2) !== button) throw new Error("More is covered");
  }
  if (${open}) {
    lines[0].querySelector("button").click();
    await pause(100);
    for (const text of lines[0].querySelectorAll(".banner")) if (text.scrollWidth > text.clientWidth + 1) throw new Error("the open notice is cut");
  }
  const after = [sizes(), resizes()];
  if (before[0] !== after[0] || before[1] !== after[1]) throw new Error("the terminal changed: " + JSON.stringify([before, after]));
})()` });
const gone = { eval: `(async () => {
  const { daemon, ids } = window.__kairosDemo;
  for (const id of Object.values(ids.agents)) daemon.setNotices(id, {});
  await new Promise((r) => setTimeout(r, 800));
  if (document.querySelector(".agent-notice-lines") !== null) throw new Error("the notice stays after it is over");
})()` };

const skipTour = { clickText: "Skip" };
const phone = { width: 390, query: { layout: "mobile", agent: "working" } };
export const SCENARIOS = [
  ...["dark", "light"].map((colorScheme) => ({ name: `notices-supervise-${colorScheme}`, colorScheme, steps: [skipTour, { waitFor: ".sv-tile .terminal-container" }, check(WAITING)] })),
  { name: "notices-supervise-both-open", steps: [skipTour, { waitFor: ".sv-tile .terminal-container" }, check({ ...WAITING, ...HOOKS }, { open: true })] },
  { name: "notices-supervise-gone", steps: [skipTour, { waitFor: ".sv-tile .terminal-container" }, check(WAITING), gone] },
  { name: "notices-phone", ...phone, steps: [{ clickText: "Agent" }, { waitFor: ".m-terminal .terminal-wrap" }, check(WAITING)] },
  { name: "notices-phone-open", ...phone, colorScheme: "light", steps: [{ clickText: "Agent" }, { waitFor: ".m-terminal .terminal-wrap" }, check(HOOKS, { open: true })] },
  // The grid's tiles have room for a few words only.
  { name: "notices-phone-grid", ...phone, steps: [{ clickText: "Agent" }, { waitFor: ".m-terminal .terminal-wrap" }, { click: ".m-grid-open" }, { waitFor: "[data-testid^='grid-agent-']" }, { eval: `(async () => {
    const { daemon, ids } = window.__kairosDemo;
    for (const id of Object.values(ids.agents)) daemon.setNotices(id, ${JSON.stringify(WAITING)});
    await new Promise((r) => setTimeout(r, 800));
    const metas = [...document.querySelectorAll("[data-testid^='grid-agent-'] .m-grid-meta")].map((el) => el.textContent);
    if (metas.length === 0 || !metas.some((text) => text.startsWith("message waiting"))) throw new Error("no tile says it: " + JSON.stringify(metas));
  })()` }] },
];
