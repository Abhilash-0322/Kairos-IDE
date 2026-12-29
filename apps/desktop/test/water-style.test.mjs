// KAI-352: Settings › Appearance › Style › Dark Water (theme/water-prefs.ts, water-splash.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppearanceStore } from "../dist/renderer/theme/appearance-prefs.js";
import { contrast } from "../dist/renderer/theme/highlight-color.js";
import { SURFACE_STYLES, parseSurfaceStyle } from "../dist/renderer/theme/surface-style.js";
import { waterMotes, waterPattern } from "../dist/renderer/theme/water-layer.js";
import { DEFAULT_WATER, WATER_KEY, WATER_THEMES, WaterStore, normalizeWater, parseWater, waterColor, waterCss, waterTokens } from "../dist/renderer/theme/water-prefs.js";
import { SPLASH_SECONDS, SplashSim } from "../dist/renderer/theme/water-splash.js";
import { WaterDetails } from "../dist/renderer/settings/sections/WaterDetails.js";

const memory = (initial = {}) => {
  const map = new Map(Object.entries(initial));
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } };
};
const fakeRoot = () => {
  const attrs = new Map();
  return { attrs, setAttribute: (k, v) => { attrs.set(k, v); }, removeAttribute: (k) => { attrs.delete(k); } };
};
const settings = WATER_THEMES.flatMap((t) => [0, 50, 100].map((depth) => ({ ...DEFAULT_WATER, theme: t.id, depth })));

test("Dark Water has three themes; Liquid Metal is no longer a style, and a stored one reads as Standard", () => {
  assert.deepEqual(WATER_THEMES.map((t) => t.label), ["Hadal Black", "Abyssal Trench", "Bioluminescent Lagoon"]);
  assert.deepEqual(SURFACE_STYLES.map((s) => s.id), ["standard", "glass", "dark-water", "letterpress", "jade"]);
  assert.equal(parseSurfaceStyle("liquid-metal"), "standard");
});

test("stored water choices are checked field by field; anything malformed reads as the default", () => {
  for (const raw of [null, "", "{", "null", "[]", '{"theme":"reef"}']) assert.deepEqual(parseWater(raw), DEFAULT_WATER, String(raw));
  assert.deepEqual(normalizeWater({ theme: "lagoon", depth: 900, paneOpacity: -4, glass: "yes", fish: true, fishColor: "url(x)" }),
    { ...DEFAULT_WATER, theme: "lagoon", depth: 100, paneOpacity: 10, fish: true });
});

test("text reads on every pane at every darkness, and panes stay visible against the water", () => {
  for (const p of settings) {
    const t = waterTokens(p), at = `${p.theme} ${p.depth}`;
    for (const ground of [t.bg, t.surface, t["surface-2"], waterColor(p)]) {
      assert.ok(contrast(t.text, ground) >= 7, `${at} text on ${ground}`);
      assert.ok(contrast(t["text-muted"], ground) >= 4.5, `${at} muted on ${ground}: ${contrast(t["text-muted"], ground).toFixed(2)}`);
    }
    assert.notEqual(t.surface, waterColor(p), `${at} cards differ from the water`);
  }
});

test("Hadal Black keeps a gray highlight and gray panes", () => {
  const hadal = WATER_THEMES[0];
  for (const hex of [hadal.highlight, hadal.splash, hadal.pane, hadal.light]) {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    assert.ok(Math.max(...c) - Math.min(...c) <= 10, `${hex} is close to gray`);
  }
  assert.match(waterCss(DEFAULT_WATER), /--fq-accent: #d4d6d9;/);
  assert.doesNotMatch(waterCss({ ...DEFAULT_WATER, matchHighlight: false }), /--fq-accent/);
});

test("panes are solid unless Glass panes is on, and Opaque backgrounds keeps them solid", () => {
  const solid = waterCss(DEFAULT_WATER), glass = waterCss({ ...DEFAULT_WATER, glass: true, paneOpacity: 40 });
  assert.doesNotMatch(solid, /--fq-surface: rgba|--fq-glass-terminal/);
  assert.match(glass, /\[data-water="on"\]:not\(\[data-opaque="on"\]\) \{[^}]*--fq-surface: rgba\([^)]*, 0\.4\)[^}]*--fq-glass-terminal: 0\.4;/);
  assert.match(solid, /\[data-opaque="on"\] \{ --fq-chrome: #/);
});

test("the store writes its sheet only while Dark Water is on, sheet before attribute", () => {
  const storage = memory(), root = fakeRoot(), order = [];
  const set = root.setAttribute;
  root.setAttribute = (k, v) => { order.push("attribute"); set(k, v); };
  let css = null;
  const store = new WaterStore(storage, root, (text) => { order.push("sheet"); css = text; });
  store.update({ theme: "abyss" });
  assert.equal(css, "");
  assert.equal(root.attrs.has("data-water-theme"), false);
  order.length = 0;
  store.setActive(true);
  assert.deepEqual(order, ["sheet", "attribute"]);
  assert.match(css, /data-style="dark-water"/);
  store.setActive(false);
  assert.equal(css, "");
  assert.equal(root.attrs.has("data-water-theme"), false);
  assert.equal(JSON.parse(storage.map.get(WATER_KEY)).theme, "abyss");
  store.update({ theme: "hadal" });
  assert.equal(storage.map.has(WATER_KEY), false, "the default leaves nothing stored");
  storage.setItem(WATER_KEY, '{"theme":"lagoon"}');
  store.refresh();
  assert.equal(store.current.theme, "lagoon");
});

test("Dark Water draws dark in light mode without changing the saved appearance", () => {
  const storage = memory({ "kairos.appearance": "light" }), root = fakeRoot(), store = new AppearanceStore(storage, root);
  store.apply(); store.force("dark");
  assert.equal(root.attrs.get("data-theme"), "dark");
  assert.equal(store.current.theme, "light");
  store.update({ accent: "muted" });
  assert.equal(root.attrs.get("data-theme"), "dark");
  assert.equal(storage.map.get("kairos.appearance"), "light");
  store.force(null);
  assert.equal(root.attrs.get("data-theme"), "light");
});

test("a splash spreads outward, stays finite, and fades out", () => {
  let seed = 3;
  const sim = new SplashSim(() => (seed = (seed * 16807) % 2147483647) / 2147483647);
  assert.ok(sim.drops.length >= 2 && sim.drops.length <= 4);
  const pixels = new Uint8ClampedArray(sim.size ** 2 * 4), c = sim.size / 2;
  const reach = () => {
    let far = 0;
    sim.shade(pixels, [255, 255, 255]);
    for (let i = 0; i < sim.size ** 2; i += 1) if (pixels[i * 4 + 3] > 12) far = Math.max(far, Math.hypot((i % sim.size) - c, Math.floor(i / sim.size) - c));
    return far;
  };
  sim.advance(0.1); const early = reach(), high = sim.peak();
  sim.advance(0.35); const later = reach();
  assert.ok(early > 0 && later > early + 10, `${early} then ${later}`);
  sim.advance(5);
  assert.equal(sim.done, true);
  assert.ok(sim.time <= SPLASH_SECONDS + 0.01);
  assert.ok(Number.isFinite(sim.peak()) && sim.peak() < high, "it settles");
  assert.equal(reach(), 0, "nothing is left on screen at the end");
});

test("textures are data URLs, as the content security policy allows; water.css stays cheap", () => {
  for (const t of WATER_THEMES) assert.match(waterPattern(t.id), /^url\("data:image\/svg\+xml,/);
  assert.equal(waterMotes(), waterMotes());
  const css = readFileSync(new URL("../src/renderer/theme/water.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /filter|text-shadow|gradient/);
});

test("the settings list the three themes, the darkness slider, and the switches", () => {
  const html = renderToStaticMarkup(createElement(WaterDetails));
  for (const text of [...WATER_THEMES.map((t) => t.label), "Darker, less water", "Match highlight to the water", "Glass panes", "Splash on click", "Fish"]) assert.ok(html.includes(`>${text}<`), text);
  for (const text of ["Pane opacity", "Custom fish color"]) assert.ok(!html.includes(text), `${text} opens with its switch`);
});
