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
import {
  DEFAULT_WATER, SAND_COLORS, WATER_KEY, WATER_THEMES, WaterStore, normalizeWater, parseWater,
  waterColor, waterCss, waterPolarity, waterTokens,
} from "../dist/renderer/theme/water-prefs.js";
import { SPLASH_SECONDS, SPLASH_SIZE, SplashSim } from "../dist/renderer/theme/water-splash.js";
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

test("Dark Water has four themes including light Warm Sand; Liquid Metal is no longer a style", () => {
  assert.deepEqual(WATER_THEMES.map((t) => t.label), ["Hadal Black", "Abyssal Trench", "Bioluminescent Lagoon", "Warm Sand"]);
  assert.equal(waterPolarity({ ...DEFAULT_WATER, theme: "hadal" }), "dark");
  assert.equal(waterPolarity({ ...DEFAULT_WATER, theme: "sand" }), "light");
  assert.deepEqual(SURFACE_STYLES.map((s) => s.id), ["standard", "glass", "dark-water", "letterpress", "jade"]);
  assert.equal(parseSurfaceStyle("liquid-metal"), "standard");
});

test("stored water choices are checked field by field; anything malformed reads as the default", () => {
  for (const raw of [null, "", "{", "null", "[]", '{"theme":"reef"}']) assert.deepEqual(parseWater(raw), DEFAULT_WATER, String(raw));
  assert.deepEqual(normalizeWater({ theme: "lagoon", depth: 900, motion: "turbo", sandColor: "url(bad)", paneOpacity: -4, glass: "yes", fish: true, fishColor: "url(x)" }),
    { ...DEFAULT_WATER, theme: "lagoon", depth: 100, paneOpacity: 10, fish: true });
  assert.equal(normalizeWater({ splashOverPanes: false }).splashOverPanes, false);
  assert.equal(normalizeWater({ splashOverPanes: "nope" }).splashOverPanes, true);
  assert.equal(normalizeWater({ motion: "alive", sandColor: "#F3F1EC" }).motion, "alive");
  assert.equal(normalizeWater({ motion: "still", sandColor: "#F3F1EC" }).sandColor, "#f3f1ec");
});

test("text reads on every pane at every darkness/shadow level and sand preset, and panes differ from water", () => {
  for (const p of settings) {
    const t = waterTokens(p), at = `${p.theme} ${p.depth}`;
    for (const ground of [t.bg, t.surface, t["surface-2"], waterColor(p)]) {
      assert.ok(contrast(t.text, ground) >= 7, `${at} text on ${ground}: ${contrast(t.text, ground).toFixed(2)}`);
      assert.ok(contrast(t["text-muted"], ground) >= 4.5, `${at} muted on ${ground}: ${contrast(t["text-muted"], ground).toFixed(2)}`);
    }
    assert.notEqual(t.surface, waterColor(p), `${at} cards differ from the water`);
  }
  for (const preset of SAND_COLORS) {
    const p = { ...DEFAULT_WATER, theme: "sand", sandColor: preset.color };
    const t = waterTokens(p);
    assert.ok(contrast(t.text, t.surface) >= 7, `sand ${preset.label}`);
    assert.ok(contrast(t["text-muted"], t.surface) >= 4.5, `sand muted ${preset.label}`);
  }
});

test("Hadal Black keeps a gray highlight and gray panes; Warm Sand forces light color-scheme", () => {
  const hadal = WATER_THEMES[0];
  for (const hex of [hadal.highlight, hadal.splash, hadal.pane, hadal.light]) {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    assert.ok(Math.max(...c) - Math.min(...c) <= 10, `${hex} is close to gray`);
  }
  assert.match(waterCss(DEFAULT_WATER), /color-scheme: dark;[\s\S]*--fq-accent: #d4d6d9;/);
  assert.match(waterCss({ ...DEFAULT_WATER, theme: "sand" }), /color-scheme: light;/);
  assert.doesNotMatch(waterCss({ ...DEFAULT_WATER, matchHighlight: false }), /--fq-accent/);
});

test("panes and terminals are solid unless Glass panes is on, and Opaque backgrounds keeps them solid", () => {
  const solid = waterCss(DEFAULT_WATER), glass = waterCss({ ...DEFAULT_WATER, glass: true, paneOpacity: 40 });
  assert.doesNotMatch(solid, /--fq-surface: rgba|--fq-glass-terminal/);
  assert.match(glass, /\[data-water="on"\]:not\(\[data-opaque="on"\]\) \{[^}]*--fq-surface: rgba\([^)]*, 0\.4\)[^}]*--fq-glass-terminal: 0\.4;/);
  assert.match(solid, /\[data-opaque="on"\] \{ --fq-chrome: #/);
  const css = readFileSync(new URL("../src/renderer/theme/water.css", import.meta.url), "utf8");
  assert.match(css, /:root\[data-water="on"\]\[data-water-theme\*="glass"\] :is\(\.sv-tile, \.sv-tile-body, \.pane\) \{ background: transparent; \}/);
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
  storage.setItem(WATER_KEY, '{"theme":"sand","motion":"alive"}');
  store.refresh();
  assert.equal(store.current.theme, "sand");
  assert.equal(store.current.motion, "alive");
});

test("Dark Water forces dark or light polarity without changing the saved appearance", () => {
  const storage = memory({ "kairos.appearance": "light" }), root = fakeRoot(), store = new AppearanceStore(storage, root);
  store.apply(); store.force("dark");
  assert.equal(root.attrs.get("data-theme"), "dark");
  assert.equal(store.current.theme, "light");
  store.force("light");
  assert.equal(root.attrs.get("data-theme"), "light");
  store.update({ accent: "muted" });
  assert.equal(storage.map.get("kairos.appearance"), "light");
  store.force(null);
  assert.equal(root.attrs.get("data-theme"), "light");
});

test("a splash is compact and irregular, spreads outward, stays finite, softens shadows on light sand, and fades out", () => {
  assert.ok(SPLASH_SIZE <= 140, `smaller splash footprint: ${SPLASH_SIZE}`);
  let seed = 3;
  const sim = new SplashSim(() => (seed = (seed * 16807) % 2147483647) / 2147483647);
  assert.ok(sim.drops.length >= 2 && sim.drops.length <= 5);
  const darkPx = new Uint8ClampedArray(sim.size ** 2 * 4), lightPx = new Uint8ClampedArray(sim.size ** 2 * 4), c = sim.size / 2;
  const reach = (out, lightMode) => {
    let far = 0;
    sim.shade(out, [255, 255, 255], lightMode);
    for (let i = 0; i < sim.size ** 2; i += 1) if (out[i * 4 + 3] > 12) far = Math.max(far, Math.hypot((i % sim.size) - c, Math.floor(i / sim.size) - c));
    return far;
  };
  sim.advance(0.1); const early = reach(darkPx, false), high = sim.peak();
  // Irregularity check: ripple intensity/reach should vary noticeably around the splash.
  const axisEnergy = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
  ].map(([dx, dy]) => {
    let sum = 0;
    for (let r = 1; r < c; r += 1) {
      const x = Math.round(c + dx * r), y = Math.round(c + dy * r);
      sum += darkPx[(y * sim.size + x) * 4 + 3];
    }
    return sum;
  });
  assert.ok(Math.max(...axisEnergy) > Math.min(...axisEnergy) * 1.35, `irregular intensity across axes: ${axisEnergy}`);
  reach(lightPx, true);
  sim.advance(0.32); const later = reach(darkPx, false);
  assert.ok(early > 0 && later > early + 5, `${early} then ${later}`);
  const diagReach = [
    [1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [-0.7, 0.7], [0.7, -0.7], [-0.7, -0.7],
  ].map(([dx, dy]) => {
    let far = 0;
    for (let r = 1; r < c; r += 1) {
      const x = Math.round(c + dx * r), y = Math.round(c + dy * r);
      if (darkPx[(y * sim.size + x) * 4 + 3] > 12) far = r;
    }
    return far;
  });
  assert.ok(Math.max(...diagReach) - Math.min(...diagReach) >= 4, `irregular reach across 8 directions: ${diagReach}`);
  sim.advance(5);
  assert.equal(sim.done, true);
  assert.ok(sim.time <= SPLASH_SECONDS + 0.01);
  assert.ok(Number.isFinite(sim.peak()) && sim.peak() < high, "it settles");
  assert.equal(reach(darkPx, false), 0, "nothing is left on screen at the end");
});

test("textures are data URLs, as the content security policy allows; water.css stays cheap and animated", () => {
  for (const t of WATER_THEMES) assert.match(waterPattern(t.id), /^url\("data:image\/svg\+xml,/);
  assert.equal(waterMotes(), waterMotes());
  const css = readFileSync(new URL("../src/renderer/theme/water.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /filter|text-shadow|gradient/);
  assert.match(css, /@keyframes kw-drift-light/);
  assert.match(css, /data-motion="calm"/);
  assert.match(css, /data-motion="alive"/);
});

test("the settings list the four themes, water animation, darkness slider, and switches", () => {
  const html = renderToStaticMarkup(createElement(WaterDetails));
  for (const text of [...WATER_THEMES.map((t) => t.label), "Darker, less water", "Water animation", "Still", "Calm", "Alive", "Match highlight to the water", "Glass panes", "Splash on click", "Splash over panes", "Fish"]) {
    assert.ok(html.includes(`>${text}<`), text);
  }
  for (const text of ["Pane opacity", "Custom fish color", "Custom sand color"]) assert.ok(!html.includes(text), `${text} opens with its switch`);
});
