// KAI-289: the mounted sign-in rows over time. A check that fails is repeated on its own, and only a
// row whose retries ran out shows the cross and "Check failed", to the eye and to a screen reader.
import assert from "node:assert/strict";
import { test } from "node:test";
import { click, installFakeDom } from "./fake-dom.mjs";
import { FakeBridge } from "./fake-bridge.mjs";

const document = installFakeDom();
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { GitHubContent, SignInRows } = await import("../dist/renderer/walkthrough/Walkthrough.js");
const { ACCOUNT_LABEL, FAILED_RETRIES, POLL_MS, RETRYING_CHECK, SLOW_CHECK } = await import("../dist/renderer/walkthrough/accounts.js");

const run = (exitCode, stdout = "", stderr = "", timedOut = false) => ({ exitCode, stdout, stderr, timedOut });
const TIMEOUT = run(null, "", "", true);
const BROKEN = run(2, "", "network unreachable");
const CLAUDE_IN = run(0, '{"loggedIn": true}');
const ABSENT = run(127);
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** Mounts the rows. `answers[p]` lists p's results in order, the last one repeating; other CLIs are absent. */
async function open(t, answers, { content = SignInRows, signIn = async () => {} } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = {};
  const status = async (p) => { const n = calls[p] = (calls[p] ?? 0) + 1; const list = answers[p] ?? [ABSENT]; return list[Math.min(n, list.length) - 1]; };
  const bridge = Object.assign(new FakeBridge(), { accounts: { status, signIn } });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  root.render(createElement(content, { bridge }));
  t.after(() => { root.unmount(); document.body.removeChild(container); });
  await settle();
  const pass = async (ms) => { t.mock.timers.tick(ms); await settle(); };
  const line = (p) => container.all((n) => (n.getAttribute("class") ?? "").split(" ")[0] === "tour-account").find((n) => n.all((b) => b.nodeName === "B")[0].textContent === ACCOUNT_LABEL[p]);
  await pass(0);
  return {
    calls,
    round: () => pass(POLL_MS),
    /** [spoken label, tooltip, glyph, detail] */
    row: (p) => {
      const mark = line(p).all((n) => n.getAttribute("role") === "img")[0];
      return [mark.getAttribute("aria-label"), mark.getAttribute("title"), mark.textContent, line(p).all((n) => n.nodeName === "SPAN")[1].textContent];
    },
    press: async (text, p) => { click(container, (p === undefined ? container : line(p)).all((n) => n.nodeName === "BUTTON" && n.textContent.includes(text))[0]); await settle(); },
  };
}
const pending = (detail) => ["Checking", "Checking", "…", detail];
const failed = (detail) => ["Check failed", "Check failed", "✗", detail];
const SIGNED_IN = ["Signed in", "Signed in", "✓", "Signed in to your Claude Pro or Max plan"];

test("a check that times out, then answers, goes from slow to signed in without a cross", async (t) => {
  const s = await open(t, { claude: [TIMEOUT, TIMEOUT, CLAUDE_IN] });
  assert.deepEqual(s.row("claude"), pending(SLOW_CHECK));
  await s.round();
  assert.deepEqual(s.row("claude"), pending(SLOW_CHECK));
  await s.round();
  assert.deepEqual(s.row("claude"), SIGNED_IN);
});

test("a check that keeps timing out shows the cross only after its last retry; Check again starts over", async (t) => {
  // Codex signed in: nothing but the retries keeps the checks going.
  const s = await open(t, { codex: [run(0)], claude: [...Array(FAILED_RETRIES + 1).fill(TIMEOUT), TIMEOUT, CLAUDE_IN] });
  for (let retry = 0; retry < FAILED_RETRIES; retry++) {
    assert.deepEqual(s.row("claude"), pending(SLOW_CHECK), `before retry ${retry + 1}`);
    await s.round();
  }
  assert.deepEqual(s.row("claude"), failed("The status check timed out."));
  await s.round();
  assert.equal(s.calls.claude, FAILED_RETRIES + 1, "no more checks on their own");
  await s.press("Check again");
  assert.deepEqual(s.row("claude"), pending(SLOW_CHECK));
  await s.round();
  assert.deepEqual(s.row("claude"), SIGNED_IN);
});

test("a hard failure is not called slow, and names its reason once the retries run out", async (t) => {
  const s = await open(t, { claude: [BROKEN] });
  for (let retry = 0; retry < FAILED_RETRIES; retry++) {
    assert.deepEqual(s.row("claude"), pending(RETRYING_CHECK));
    await s.round();
  }
  assert.deepEqual(s.row("claude"), failed("network unreachable (exit 2)"));
  await s.round();
  assert.deepEqual(s.row("claude"), failed("network unreachable (exit 2)"), "nobody is signed in, so checks go on; the cross stays");
});

test("each provider has its own retries: one that ran out does not use up another's", async (t) => {
  const kimiOut = run(0, "");
  const s = await open(t, { claude: [TIMEOUT], kimi: [...Array(FAILED_RETRIES + 1).fill(kimiOut), TIMEOUT] });
  for (let i = 0; i <= FAILED_RETRIES; i++) await s.round();
  assert.equal(s.row("claude")[0], "Check failed");
  assert.deepEqual(s.row("kimi"), pending(SLOW_CHECK));
});

test("a sign-in window that cannot open is a failure at once, not a retry", async (t) => {
  const s = await open(t, { claude: [run(1, '{"loggedIn": false}')] }, { signIn: async () => { throw new Error("no terminal"); } });
  await s.press("Sign in", "claude");
  assert.deepEqual(s.row("claude"), failed("Could not open a terminal: no terminal"));
  await s.round();
  assert.deepEqual(s.row("claude"), failed("Could not open a terminal: no terminal"));
});

test("the GitHub step repeats no check on its own, so its failure shows at once", async (t) => {
  const s = await open(t, { github: [TIMEOUT] }, { content: GitHubContent });
  assert.deepEqual(s.row("github"), failed("The status check timed out."));
  await s.round();
  assert.equal(s.calls.github, 1);
});
