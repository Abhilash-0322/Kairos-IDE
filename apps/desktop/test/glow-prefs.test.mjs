// KAI-352: Settings › Appearance › Pane highlight & glow (theme/glow-prefs.ts + GlowPicker.tsx).
// Checks exact style order (default, halo, horizon, underlight, spotlight, dotted, dashed, corners, double),
// strictly outer-only shadows (zero inset bleed or interior gradients), clamping/fallback, scoping,
// persistence, and SSR rendering of GlowPicker + AppearanceTab.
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

test("GLOW_STYLES starts with default, halo, horizon, underlight, spotlight and defaults to default", () => {
  assert.deepEqual(
    GLOW_STYLES.slice(0, 5).map((s) => s.id),
    ["default", "halo", "horizon", "underlight", "spotlight"],
  );
  assert.deepEqual(
    GLOW_STYLES.slice(5).map((s) => s.id),
    ["dotted", "dashed", "corners", "double", "liquid-metal"],
  );
  assert.equal(DEFAULT_GLOW_PREFS.style, "default");
  assert.equal(DEFAULT_GLOW_PREFS.paneLift, false);
});

test("parseGlowPrefs clamps intensity and falls back safely on malformed values", () => {
  for (const bad of [null, undefined, "", "{", "[]", "\"glow\""]) {
    assert.deepEqual(parseGlowPrefs(bad), DEFAULT_GLOW_PREFS);
  }
  assert.equal(parseGlowPrefs(JSON.stringify({ intensity: -20 })).intensity, GLOW_INTENSITY_MIN);
  assert.equal(parseGlowPrefs(JSON.stringify({ intensity: 999 })).intensity, GLOW_INTENSITY_MAX);
  assert.equal(parseGlowPrefs(JSON.stringify({ style: "neon-disco" })).style, "default");
  assert.equal(parseGlowPrefs(JSON.stringify({ colorMode: "custom", customColor: "red" })).colorMode, "match");
  assert.equal(parseGlowPrefs(JSON.stringify({ colorMode: "custom", customColor: "#AABBCC" })).customColor, "#aabbcc");
  assert.equal(parseGlowPrefs(JSON.stringify({ secondaryColor: "#112233" })).secondaryColor, "#112233");
  assert.equal(parseGlowPrefs(JSON.stringify({ paneLift: true, dimInactive: true })).paneLift, true);
  assert.equal(parseGlowPrefs(JSON.stringify({ paneLift: true, dimInactive: true })).dimInactive, true);
});

test("every highlight style stays strictly outer-only (no inset blur or interior gradient bleed)", () => {
  for (const mode of ["dark", "light"]) {
    for (const style of GLOW_STYLES) {
      const tokens = glowTokensFor({ ...DEFAULT_GLOW_PREFS, style: style.id, intensity: 140 }, mode);
      assert.doesNotMatch(tokens["--fq-glow-shadow"], /\binset\b/, `${style.id} (${mode}) shadow must not use inset`);
      assert.doesNotMatch(tokens["--fq-glow-shadow-card"], /\binset\b/, `${style.id} (${mode}) card shadow must not use inset`);
      assert.doesNotMatch(tokens["--fq-glow-shadow-soft"], /\binset\b/, `${style.id} (${mode}) soft shadow must not use inset`);
      assert.doesNotMatch(tokens["--fq-glow-orchestrator-shadow"], /\binset\b/, `${style.id} (${mode}) orchestrator shadow must not use inset`);
      assert.equal(tokens["--fq-glow-gradient"], undefined);
      assert.equal(tokens["--fq-glow-floor"], undefined);
    }
    const off = glowTokensFor({ ...DEFAULT_GLOW_PREFS, style: "halo", intensity: 0 }, mode);
    assert.equal(off["--fq-glow-shadow"], "none");
    assert.equal(off["--fq-glow-outline"], "none");
  }
  const dotted = glowTokensFor({ ...DEFAULT_GLOW_PREFS, style: "dotted" }, "dark");
  assert.match(dotted["--fq-glow-outline"], /dotted/);
  const dashed = glowTokensFor({ ...DEFAULT_GLOW_PREFS, style: "dashed" }, "dark");
  assert.match(dashed["--fq-glow-outline"], /dashed/);
  const autoSec = deriveSecondaryGlow("#0a84ff", "dark");
  assert.match(autoSec, /^#[0-9a-f]{6}$/);
  assert.notEqual(autoSec, "#0a84ff");
});

test("glowCss scopes dark and light rules separately and glowAttributes reflects toggles", () => {
  const css = glowCss({ ...DEFAULT_GLOW_PREFS, style: "horizon", intensity: 120 });
  for (const line of css.split("\n")) assert.match(line, /prefers-color-scheme|data-theme=/);
  assert.match(css, /--fq-glow-shadow:/);
  assert.match(css, /--fq-glow-outline:/);

  const attrs = glowAttributes({ ...DEFAULT_GLOW_PREFS, style: "corners", dimInactive: true, paneLift: true });
  assert.equal(attrs["data-glow-style"], "corners");
  assert.equal(attrs["data-glow-lift"], "on");
  assert.equal(attrs["data-glow-pulse"], "on");
  assert.equal(attrs["data-glow-dim"], "on");

  const offAttrs = glowAttributes({ ...DEFAULT_GLOW_PREFS, intensity: 0, dimInactive: true, paneLift: true });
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
  assert.equal(root.attrs.get("data-glow-style"), "default");
  assert.equal(root.attrs.get("data-glow-dim"), undefined);

  const broken = { getItem() { throw new Error("nope"); }, setItem() { throw new Error("full"); }, removeItem() { throw new Error("nope"); } };
  const fragile = new GlowStore(broken, new FakeRoot(), () => { throw new Error("no doc"); });
  fragile.update({ intensity: 80 });
  assert.equal(fragile.current.intensity, 80);
});

test("GlowPicker renders all 9 styles in order, intensity slider, color controls, effect toggles, and preview", () => {
  const html = renderToStaticMarkup(createElement(GlowPicker));
  assert.ok(html.includes("Pane highlight"));
  assert.ok(html.includes('aria-label="Glow style"'));
  let lastIdx = -1;
  for (const s of GLOW_STYLES) {
    const idx = html.indexOf(`<span>${s.label}</span>`);
    assert.ok(idx > lastIdx, `${s.label} should appear in exact order`);
    lastIdx = idx;
  }
  assert.ok(!html.includes("Ambient light wash"), "interior wash toggle should be gone");
  assert.ok(html.includes('aria-label="Glow intensity"'));
  assert.ok(html.includes('aria-label="Glow color"'));
  assert.ok(html.includes('aria-label="Custom glow color"'));
  assert.ok(html.includes("Match highlight"));
  assert.ok(html.includes("Subtle pane lift"));
  assert.ok(html.includes("Orchestrator breathing glow"));
  assert.ok(html.includes("Dim inactive panes"));
  assert.ok(html.includes('class="glow-preview"'));
  assert.ok(renderToStaticMarkup(createElement(AppearanceTab, { ctx: {} })).includes('class="glow-picker"'));
});
