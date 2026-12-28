// KAI-353: Process, Settings and Remote access cover the workbench, so the native preview under them
// hides, and comes back with the workbench; Process is one of the mode switcher's choices. A failed
// check fails the scenario.
// Run: node apps/desktop/test/live/demo/screenshot.mjs --scenarios <this file> --out <folder>

const skipTour = { clickText: "Skip" };
const mode = (name) => ({ eval: `[...document.querySelectorAll(".wb-segmented[aria-label='Work mode'] [role=radio]")].find((el) => el.textContent.startsWith(${JSON.stringify(name)})).click()` });

/** The one marked choice, whether the native preview is on screen, and whether Process is open. */
const expect = (checked, preview, process) => ({ eval: `(async () => {
  const read = () => {
    const frame = document.querySelector("#native-preview");
    return JSON.stringify({
      checked: [...document.querySelectorAll(".wb-segmented[aria-label='Work mode'] [aria-checked=true]")].map((el) => el.firstChild.textContent),
      preview: frame !== null && frame.style.visibility !== "hidden" && frame.getBoundingClientRect().width > 1,
      process: document.querySelector(".tm-views") !== null,
    });
  };
  const want = JSON.stringify({ checked: [${JSON.stringify(checked)}], preview: ${preview}, process: ${process} });
  const end = Date.now() + 3000;
  while (read() !== want && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  // It stays that way: a late move or a resize must not bring the preview back.
  dispatchEvent(new Event("resize"));
  await new Promise((r) => setTimeout(r, 300));
  if (read() !== want) throw new Error("is " + read() + ", not " + want + "; calls " + JSON.stringify(window.__kairosDemo.previewCalls));
})()` });

const scenario = (name, steps, extra = {}) => ({ name: `process-cover-${name}`, query: { fresh: 1, canvas: 1 }, ...extra, steps: [skipTour, ...steps] });
// Entering Prototype closes the queue rail, which holds the gear and the Remote access pill.
const queue = { click: "[aria-label='Show queue']" };
const prototype = [mode("Prototype"), expect("Prototype", true, false)];
// An HTML file opened for editing is a tab beside the canvas, in Prototype.
const page = [{ clickText: "View Context" }, { clickText: "mockup.html" }, { clickText: "Edit" }, { waitFor: ".files-page .cv-stage" }, expect("Prototype", true, false)];

export const SCENARIOS = [
  scenario("prototype", prototype),
  scenario("process", [...prototype, mode("Process"), expect("Process", false, true)]),
  scenario("process-light", [...prototype, mode("Process"), expect("Process", false, true)], { colorScheme: "light" }),
  scenario("process-again", [...prototype, mode("Process"), mode("Process"), expect("Process", false, true)]),
  scenario("back", [...prototype, mode("Process"), expect("Process", false, true), mode("Prototype"), expect("Prototype", true, false)]),
  scenario("supervise", [...prototype, mode("Process"), expect("Process", false, true), mode("Supervise"), expect("Supervise", false, false)]),
  scenario("review", [...prototype, mode("Process"), expect("Process", false, true), mode("Review"), expect("Review", false, false)]),
  scenario("settings", [...prototype, queue, { click: "[aria-label='Settings']" }, { waitFor: ".settings-page" }, expect("Prototype", false, false), mode("Prototype"), expect("Prototype", true, false)]),
  scenario("remote", [...prototype, queue, { click: ".remote-pill" }, { waitFor: ".remote-sheet" }, expect("Prototype", false, false), mode("Prototype"), expect("Prototype", true, false)]),
  scenario("page", [...page, mode("Process"), expect("Process", false, true), mode("Prototype"), expect("Prototype", true, false)]),
];
