// KAI-352: Cotton Letterpress and Smoked Jade (theme/material-prefs.ts), the painted pixel fish
// (theme/fish-patterns.ts), and the Liquid Metal pane highlight (theme/liquid-metal.css).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BackgroundStore, hexToOklch, neutralTokens } from "../dist/renderer/theme/background-theme.js";
import { FISH_H, FISH_W, FishStore, MAX_PATTERNS, NAME_MAX, PATTERNS_KEY, fishRuns, parsePatterns, templateCells } from "../dist/renderer/theme/fish-patterns.js";
import { DEFAULT_GLOW_PREFS, glowTokensFor } from "../dist/renderer/theme/glow-prefs.js";
import { contrast } from "../dist/renderer/theme/highlight-color.js";
import { DEFAULT_MATERIALS, MATERIAL_COLORS, MATERIAL_KEY, MUTED_SHARE, MaterialStore, materialBackground, materialCss, parseMaterials } from "../dist/renderer/theme/material-prefs.js";
import { FishStudio } from "../dist/renderer/settings/sections/FishStudio.js";
import { MaterialDetails } from "../dist/renderer/settings/sections/MaterialDetails.js";
import { MemoryStore } from "./workbench-fakes.mjs";

/** What color-mix(in srgb, a share, b) gives. */
const mix = (a, b, share) => `#${[1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * share + parseInt(b.slice(i, i + 2), 16) * (1 - share)).toString(16).padStart(2, "0")).join("")}`;
const pattern = (id, name = id) => ({ id, name, cells: templateCells("#977aff") });

test("any main color gives readable text in light and dark", () => {
  const wild = ["#000000", "#ffffff", "#ff0000", "#00ff00", "#0000ff", "#ffff00"];
  for (const color of [...Object.values(MATERIAL_COLORS).flat().map((c) => c.color), ...wild]) {
    for (const mode of ["dark", "light"]) {
      const bg = materialBackground(color, mode), t = neutralTokens(bg), muted = mix(t.text, t.bg, MUTED_SHARE / 100);
      assert.equal(hexToOklch(bg).L < 0.4, mode === "dark", `${color} is ${mode} in ${mode}`);
      for (const ground of [t.bg, t.surface]) {
        assert.ok(contrast(t.text, ground) >= 7, `${color} ${mode} text on ${ground}`);
        assert.ok(contrast(muted, ground) >= 4.5, `${color} ${mode} muted on ${ground}: ${contrast(muted, ground).toFixed(2)}`);
      }
    }
  }
});

test("jade is green by default, and its veins do not follow the main color", () => {
  const { h } = hexToOklch(materialBackground(DEFAULT_MATERIALS.jade, "dark"));
  assert.ok(h > 130 && h < 180, `hue ${h}`);
  const store = new MaterialStore(new MemoryStore(), null), css = [];
  const watched = new MaterialStore(new MemoryStore(), (text) => css.push(text));
  watched.setActive("jade"); watched.update("jade", "#553560");
  assert.deepEqual(css, [materialCss("jade")], "a new color rewrites no texture");
  assert.equal(store.background, null);
  assert.equal(watched.background.custom.dark, materialBackground("#553560", "dark"));
});

test("main colors are saved per style; malformed ones read as the default", () => {
  for (const raw of [null, "", "{", "[]", '{"jade":"green"}']) assert.deepEqual(parseMaterials(raw), DEFAULT_MATERIALS, String(raw));
  const storage = new MemoryStore(), store = new MaterialStore(storage, null);
  store.update("jade", "#24405E");
  assert.deepEqual(JSON.parse(storage.getItem(MATERIAL_KEY)), { ...DEFAULT_MATERIALS, jade: "#24405e" });
  store.update("jade", DEFAULT_MATERIALS.jade);
  assert.equal(storage.getItem(MATERIAL_KEY), null);
});

test("a style's own background shows without changing the saved Background", () => {
  const storage = new MemoryStore(), attrs = new Map();
  let css = "";
  const store = new BackgroundStore(storage, { setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k) }, (text) => { css = text; });
  store.update({ preset: "slate" });
  const saved = storage.getItem("kairos.appearance.background") ?? JSON.stringify(store.current);
  store.setOverride({ preset: "custom", custom: { dark: "#102018", light: "#e0f0e8" } });
  assert.match(css, /--fq-bg: #102018/);
  assert.equal(attrs.get("data-background"), "custom #102018 #e0f0e8");
  assert.equal(store.current.preset, "slate");
  assert.equal(storage.getItem("kairos.appearance.background") ?? JSON.stringify(store.current), saved);
  store.setOverride(null);
  assert.equal(attrs.get("data-background"), "slate");
});

test("a painted fish is saved under its name, edited in place, and removed", () => {
  const storage = new MemoryStore(), store = new FishStore(storage);
  assert.equal(store.save(pattern("a", "Dot")), true);
  assert.equal(store.save({ ...pattern("a", "Dotty") }), true);
  assert.deepEqual(new FishStore(storage).current.map((p) => p.name), ["Dotty"]);
  assert.equal(store.save({ id: "b", name: "Ghost", cells: Array(FISH_W * FISH_H).fill(null) }), false, "an empty fish is not saved");
  for (let i = 0; i < MAX_PATTERNS + 3; i += 1) store.save(pattern(`n${i}`));
  assert.equal(store.current.length, MAX_PATTERNS);
  for (const p of store.current) store.remove(p.id);
  assert.equal(storage.getItem(PATTERNS_KEY), null);
});

test("stored fish are checked: size, colors, names, and duplicates", () => {
  const good = pattern("a", `  ${"x".repeat(60)}`), bad = [...good.cells];
  bad[0] = "url(x)";
  const read = parsePatterns(JSON.stringify([good, good, { ...good, id: "c", cells: [1] }, { ...good, id: "d", name: 4, cells: bad }]));
  assert.deepEqual(read.map((p) => p.id), ["a", "d"]);
  assert.equal(read[0].name.length, NAME_MAX);
  assert.equal(read[1].name, "Unnamed fish");
  assert.equal(read[1].cells[0], null);
  for (const raw of [null, "{", "{}", "[null]"]) assert.deepEqual(parsePatterns(raw), []);
});

test("the template is a whole symmetric top-down fish (36x23), and its runs cover every painted cell once", () => {
  const cells = templateCells("#ff7a3c");
  assert.equal(FISH_W, 36);
  assert.equal(FISH_H, 23);
  assert.equal(cells.length, FISH_W * FISH_H);
  assert.equal(fishRuns(cells).reduce((n, [, , w]) => n + w, 0), cells.filter((c) => c !== null).length);
  for (let y = 0; y < Math.floor(FISH_H / 2); y += 1) {
    for (let x = 0; x < FISH_W; x += 1) {
      assert.equal(cells[y * FISH_W + x], cells[(FISH_H - 1 - y) * FISH_W + x], `top-down symmetry at (${x},${y})`);
    }
  }
});

test("smooth painted fish are validated and stored alongside pixel fish", () => {
  const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const storage = new MemoryStore(), store = new FishStore(storage);
  assert.equal(store.save({ id: "s1", name: "Koi", mode: "smooth", cells: [], image: tinyPng }), true);
  assert.equal(store.save({ id: "s2", name: "Bad", mode: "smooth", cells: [], image: "https://evil.example/x.png" }), false);
  assert.equal(store.save({ id: "s3", name: "Svg", mode: "smooth", cells: [], image: "data:image/svg+xml;base64,PHN2Zz4=" }), false);
  assert.equal(store.save(pattern("p1", "Pixel")), true);
  const reread = new FishStore(storage).current;
  assert.deepEqual(reread.map((p) => [p.id, p.mode ?? "pixel"]), [["s1", "smooth"], ["p1", "pixel"]]);
});

test("the Liquid Metal highlight is cut out of the pane, has no CSS animation, and follows intensity", () => {
  const css = readFileSync(new URL("../src/renderer/theme/liquid-metal.css", import.meta.url), "utf8");
  assert.match(css, /content-box exclude/);
  assert.doesNotMatch(css, /animation/, "a CSS animation restyles every frame; metal-drift.ts turns the light");
  const light = (intensity, style = "liquid-metal") => Number(glowTokensFor({ ...DEFAULT_GLOW_PREFS, style, intensity }, "dark")["--fq-metal-light"]);
  assert.equal(light(0), 0);
  assert.ok(light(100) > light(50));
  assert.equal(light(100, "halo"), 0);
});

test("the settings offer a main color, and a unified fish canvas for pixel and smooth fish", () => {
  const jade = renderToStaticMarkup(createElement(MaterialDetails, { id: "jade" }));
  for (const text of ["Main color", 'aria-label="Jade"', "stay green"]) assert.ok(jade.includes(text), text);
  const pixelStudio = renderToStaticMarkup(createElement(FishStudio, { color: "#ff7a3c", mode: "pixel" }));
  for (const text of ["Name this fish", "Save fish", "Eraser", "Brush", "Mirror", "Template", "Clear", "36 × 23"]) assert.ok(pixelStudio.includes(text), text);
  const smoothStudio = renderToStaticMarkup(createElement(FishStudio, { color: "#ff7a3c", mode: "smooth" }));
  for (const text of ["fish-canvas-smooth", "Name this fish", "Save fish", "Eraser", "Brush", "Mirror", "Template", "Clear", "smooth canvas"]) assert.ok(smoothStudio.includes(text), text);
});
