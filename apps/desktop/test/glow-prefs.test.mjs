// KAI-352: Settings › Appearance › Pane glow & highlights (theme/glow-prefs.ts + GlowPicker.tsx).
// Checks parsing/clamping, default/custom/secondary gradient CSS generation, dark/light scoping,
// data-glow-* attributes, store persistence & error resilience, and SSR rendering of GlowPicker
// and AppearanceTab.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_GLOW_PREFS, GLOW_INTENSITY_MAX, GLOW_INTENSITY_MIN, GLOW_KEY, GLOW_STYLES,
  GlowStore, deriveSecondaryGlow, glowAttributes, glowCss, glowTokensFor, parseGlowPrefs,
} from "../dist/renderer/theme/glow-prefs.js";
import { GlowPicker } from "../dist/renderer/settings/sections/GlowPicker.js";
import { AppearanceTab } from "../dist/renderer/settings/sections/AppearanceTab.js";
import { MemoryStore } from "./workbench-fakes.mjs";

class FakeRoot {
  constructor() { this.attrs = new Map(); }
  setAttribute(name, value) { this.attrs.set(name, value); }
  removeAttribute(name) { this.attrs.delete(name); }
}

test("parseGlowPrefs clamps intensity and falls back safely on malformed values", () => {
  for (const bad of [null, undefined, "", "{", "[]", "\"glow\""]) {
    assert.deepEqual(parseGlowPrefs(bad), DEFAULT_GLOW_PREFS);
  }
  assert.equal(parseGlowPrefs(JSON.stringify({ intensity: -20 })).intensity, GLOW_INTENSITY_MIN);
  assert.equal(parseGlowPrefs(JSON.stringify({ intensity: 999 })).intensity, GLOW_INTENSITY_MAX);
  assert.equal(parseGlowPrefs(JSON.stringify({ style: "neon-disco" })).style, "underlight");
  assert.equal(parseGlowPrefs(JSON.stringify({ colorMode: "custom", customColor: "red" })).colorMode, "match");
  assert.equal(parseGlowPrefs(JSON.stringify({ colorMode: "custom", customColor: "#AABBCC" })).customColor, "#aabbcc");
  assert.equal(parseGlowPrefs(JSON.stringify({ secondaryColor: "#112233" })).secondaryColor, "#112233");
  assert.equal(parseGlowPrefs(JSON.stringify({ paneLift: false, dimInactive: true })).paneLift, false);
  assert.equal(parseGlowPrefs(JSON.stringify({ paneLift: false, dimInactive: true })).dimInactive, true);
});

test("glowTokensFor emits layered gradients for each light style and respects zero intensity", () => {
  for (const mode of ["dark", "light"]) {
    for (const style of GLOW_STYLES) {
      const tokens = glowTokensFor({ ...DEFAULT_GLOW_PREFS, style: style.id }, mode);
      assert.match(tokens["--fq-glow-shadow"], /color-mix\(/);
      assert.match(tokens["--fq-glow-gradient"], /gradient\(/);
      assert.match(tokens["--fq-glow-orchestrator-shadow"], /--sv-orchestrator/);
      assert.equal(tokens["--fq-glow-color"], "var(--fq-accent)");
    }
    const off = glowTokensFor({ ...DEFAULT_GLOW_PREFS, intensity: 0 }, mode);
    assert.equal(off["--fq-glow-shadow"], "none");
    assert.equal(off["--fq-glow-gradient"], "none");
    assert.equal(off["--fq-glow-floor"], "none");
  }
  const custom = glowTokensFor({ ...DEFAULT_GLOW_PREFS, colorMode: "custom", customColor: "#ff6b6b", secondaryColor: "#ffd93d", intensity: 140 }, "dark");
  assert.equal(custom["--fq-glow-color"], "#ff6b6b");
  assert.equal(custom["--fq-glow-secondary"], "#ffd93d");
  assert.equal(custom["--fq-glow-scale"], "1.4");
  const autoSec = deriveSecondaryGlow("#0a84ff", "dark");
  assert.match(autoSec, /^#[0-9a-f]{6}$/);
  assert.notEqual(autoSec, "#0a84ff");
});

test("glowCss scopes dark and light rules separately and glowAttributes reflects toggles", () => {
  const css = glowCss({ ...DEFAULT_GLOW_PREFS, style: "horizon", intensity: 120 });
  for (const line of css.split("\n")) assert.match(line, /prefers-color-scheme|data-theme=/);
  assert.match(css, /--fq-glow-shadow:/);
  assert.match(css, /--fq-glow-orchestrator-shadow:/);

  const attrs = glowAttributes({ ...DEFAULT_GLOW_PREFS, style: "spotlight", dimInactive: true, paneLift: false });
  assert.equal(attrs["data-glow-style"], "spotlight");
  assert.equal(attrs["data-glow-lift"], null);
  assert.equal(attrs["data-glow-wash"], "on");
  assert.equal(attrs["data-glow-pulse"], "on");
  assert.equal(attrs["data-glow-dim"], "on");

  const offAttrs = glowAttributes({ ...DEFAULT_GLOW_PREFS, intensity: 0, dimInactive: true });
  assert.equal(offAttrs["data-glow-lift"], null);
  assert.equal(offAttrs["data-glow-dim"], null);
  assert.equal(offAttrs["data-glow-pulse"], null);
});

test("GlowStore persists changes, updates attributes and CSS sink, resets cleanly, and tolerates errors", () => {
  const storage = new MemoryStore();
  const root = new FakeRoot();
  const sheets = [];
  const store = new GlowStore(storage, root, (css) => sheets.push(css));
  let notifications = 0;
  store.subscribe(() => { notifications += 1; });

  store.update({ style: "halo", intensity: 150, dimInactive: true, colorMode: "custom", customColor: "#30d158" });
  store.update({ style: "halo", intensity: 150 });
  assert.equal(notifications, 1);
  assert.equal(root.attrs.get("data-glow-style"), "halo");
  assert.equal(root.attrs.get("data-glow-dim"), "on");
  assert.match(sheets.at(-1), /--fq-glow-color: #30d158;/);
  assert.equal(JSON.parse(storage.getItem(GLOW_KEY)).intensity, 150);

  const fresh = new GlowStore(storage, new FakeRoot(), null);
  assert.equal(fresh.current.style, "halo");
  assert.equal(fresh.current.customColor, "#30d158");

  store.reset();
  assert.equal(storage.getItem(GLOW_KEY), null);
  assert.equal(root.attrs.get("data-glow-style"), "underlight");
  assert.equal(root.attrs.get("data-glow-dim"), undefined);

  const broken = { getItem() { throw new Error("nope"); }, setItem() { throw new Error("full"); }, removeItem() { throw new Error("nope"); } };
  const fragile = new GlowStore(broken, new FakeRoot(), () => { throw new Error("no doc"); });
  fragile.update({ intensity: 80 });
  assert.equal(fragile.current.intensity, 80);
});

test("GlowPicker renders light styles, intensity slider, color controls, effect toggles, and preview on AppearanceTab", () => {
  const html = renderToStaticMarkup(createElement(GlowPicker));
  assert.ok(html.includes("Pane glow"));
  assert.ok(html.includes('aria-label="Glow style"'));
  for (const s of GLOW_STYLES) assert.ok(html.includes(s.label), s.label);
  assert.ok(html.includes('aria-label="Glow intensity"'));
  assert.ok(html.includes('aria-label="Glow color"'));
  assert.ok(html.includes('aria-label="Custom glow color"'));
  assert.ok(html.includes("Match highlight"));
  assert.ok(html.includes("Subtle pane lift"));
  assert.ok(html.includes("Ambient light wash"));
  assert.ok(html.includes("Orchestrator breathing glow"));
  assert.ok(html.includes("Dim inactive panes"));
  assert.ok(html.includes('class="glow-preview"'));
  assert.ok(renderToStaticMarkup(createElement(AppearanceTab, { ctx: {} })).includes('class="glow-picker"'));
});
