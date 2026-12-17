// KAI-128: the terminal's look. The default theme follows the app's tokens a
// little darker in both light and dark mode, stored preferences are
// validated, overrides win over the theme, and every change reaches the
// listeners that restyle open terminals.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  APPEARANCE_KEY, DEFAULT_APPEARANCE, FALLBACK_TOKENS, FONT_CHOICES, THEME_CHOICES, darken, kairosTheme, luminance, normalizeAppearance, onAppearanceChange,
  parseColor, readAppearance, resetAppearance, resolveTheme, terminalOptions, unavailableFontChoices, writeAppearance, fontRenders, primaryFontFamily,
} from "../dist/renderer/terminal-appearance.js";

/** The dark and light --fq-bg/--fq-text/--fq-accent values, read from tokens.css so the test follows it. */
function tokensFromCss() {
  const css = readFileSync(new URL("../src/renderer/theme/tokens.css", import.meta.url), "utf8");
  const block = (start) => css.slice(css.indexOf(start));
  const pick = (text, name) => new RegExp(`${name}:\\s*([^;]+);`).exec(text)[1].trim();
  const dark = block(":root {");
  const light = block(":root[data-theme=\"light\"]");
  return {
    dark: { bg: pick(dark, "--fq-bg"), text: pick(dark, "--fq-text"), accent: pick(dark, "--fq-accent") },
    light: { bg: pick(light, "--fq-bg"), text: pick(light, "--fq-text"), accent: pick(light, "--fq-accent") },
  };
}

test("the default theme is the app's background, a little darker, in dark and light mode", () => {
  const { dark, light } = tokensFromCss();
  for (const tokens of [dark, light]) {
    const theme = kairosTheme(tokens);
    assert.ok(luminance(theme.background) < luminance(tokens.bg), `${theme.background} is darker than ${tokens.bg}`);
    // Slightly: the same hue family, not black or a different color.
    const [r, g, b] = parseColor(theme.background);
    const [r0, g0, b0] = parseColor(tokens.bg);
    assert.ok(r >= r0 * 0.6 && g >= g0 * 0.6 && b >= b0 * 0.6, "within 40% of the app background");
    assert.equal(theme.foreground, tokens.text);
    assert.match(theme.selectionBackground, /^rgba\(/);
  }
  // Dark mode draws light ANSI white; light mode keeps "white" readable on a light page.
  assert.ok(luminance(kairosTheme(dark).white) > 0.5);
  assert.ok(luminance(kairosTheme(light).white) < 0.5);
});

test("darken and parseColor", () => {
  assert.equal(darken("#141816", 0), "#141816");
  assert.equal(darken("#ffffff", 0.5), "#808080");
  assert.deepEqual(parseColor("rgba(10, 132, 255, 0.18)"), [10, 132, 255]);
  assert.deepEqual(parseColor("#abc"), [170, 187, 204]);
  assert.equal(parseColor("var(--x)"), null);
});

test("normalizeAppearance repairs and clamps stored values", () => {
  assert.deepEqual(normalizeAppearance(null), DEFAULT_APPEARANCE);
  const fixed = normalizeAppearance({
    theme: "neon", fontFamily: "Menlo; } body { display:none", fontSize: 99, lineHeight: 0.2, cursorStyle: "beam", cursorBlink: "yes",
    colors: { background: "#ABCDEF", foreground: "red", cursor: 7 },
  });
  assert.equal(fixed.theme, "kairos");
  assert.equal(fixed.fontFamily, DEFAULT_APPEARANCE.fontFamily);
  assert.equal(fixed.fontSize, 24);
  assert.equal(fixed.lineHeight, 1);
  assert.equal(fixed.cursorStyle, "block");
  assert.equal(fixed.cursorBlink, false);
  assert.deepEqual(fixed.colors, { background: "#abcdef", foreground: null, cursor: null, selection: null });
  assert.equal(normalizeAppearance({ lineHeight: 1.234 }).lineHeight, 1.25);
});

test("color overrides win over the theme; the selection keeps an alpha", () => {
  const appearance = normalizeAppearance({ theme: "paper", colors: { background: "#101010", selection: "#ff0000" } });
  const theme = resolveTheme(appearance, FALLBACK_TOKENS);
  assert.equal(theme.background, "#101010");
  assert.equal(theme.cursorAccent, "#101010");
  assert.equal(theme.foreground, "#24292f"); // Paper's own
  assert.equal(theme.selectionBackground, "rgba(255, 0, 0, 0.45)");
});

test("common palettes survive normalization and provide every terminal color, including distinct ANSI colors", () => {
  const expected = {
    dracula: ["#282a36", "#f8f8f2", "#ff5555", "#caa9fa"],
    nord: ["#2e3440", "#d8dee9", "#bf616a", "#81a1c1"],
    "solarized-dark": ["#002b36", "#839496", "#dc322f", "#839496"],
    "solarized-light": ["#fdf6e3", "#657b83", "#dc322f", "#657b83"],
    "gruvbox-dark": ["#282828", "#ebdbb2", "#cc241d", "#83a598"],
    "one-dark": ["#282c34", "#abb2bf", "#e06c75", "#61afef"],
    "tokyo-night": ["#1a1b26", "#c0caf5", "#f7768e", "#7aa2f7"],
  };
  for (const { id } of THEME_CHOICES) {
    const appearance = normalizeAppearance({ theme: id });
    assert.equal(appearance.theme, id);
    const theme = resolveTheme(appearance, FALLBACK_TOKENS);
    assert.deepEqual(Object.keys(theme).sort(), Object.keys(resolveTheme(DEFAULT_APPEARANCE, FALLBACK_TOKENS)).sort(), id);
    for (const [key, value] of Object.entries(theme)) assert.ok(parseColor(value), `${id}.${key} is a resolved color`);
    if (expected[id]) {
      assert.deepEqual([theme.background, theme.foreground, theme.red, theme.brightBlue], expected[id]);
      const overridden = resolveTheme(normalizeAppearance({ ...appearance, colors: { foreground: "#123456" } }), FALLBACK_TOKENS);
      assert.equal(overridden.foreground, "#123456");
      assert.equal(overridden.red, theme.red);
    }
  }
  assert.ok(Object.keys(expected).every((id) => THEME_CHOICES.some((choice) => choice.id === id)));
});

test("font availability measures drawn text, so a family the webview cannot reach reads as missing", () => {
  // A fake canvas: each family has its own width; an unreachable family draws in the generic fallback.
  const widths = { monospace: 100, serif: 90, "sans-serif": 95, Menlo: 101, Monaco: 102, "Courier New": 103, "JetBrains Mono": 104 };
  const measured = [];
  const measure = (font) => {
    measured.push(font);
    const families = font.replace(/^40px /, "").split(", ").map((f) => f.replace(/^"(.*)"$/, "$1"));
    return widths[families.find((f) => widths[f] !== undefined)];
  };
  const missing = unavailableFontChoices(measure);
  assert.deepEqual([...missing].map((value) => FONT_CHOICES.find((font) => font.value === value).label).sort(),
    ["Cascadia Code", "Fira Code", "Source Code Pro"]);
  assert.ok(!measured.some((font) => font.includes("ui-monospace")), "SF Mono's system family needs no probe");
  assert.equal(fontRenders('"Fira Code", Menlo, monospace', measure), false, "the first family decides, not the fallback");
  assert.equal(fontRenders("'Courier New', monospace", measure), true);
  assert.equal(fontRenders("serif", measure), true, "a generic family always draws");
  assert.equal(primaryFontFamily(' "Iosevka Term" , Menlo'), "Iosevka Term");
  assert.equal(fontRenders('"Fira Code"', () => null), true, "no canvas keeps the menu usable");
  assert.equal(unavailableFontChoices().size, 0, "node has no document: nothing is marked");
});

test("terminalOptions sets font, cursor, and selection behavior; the follow view keeps its own font size", () => {
  const appearance = normalizeAppearance({ fontSize: 15, lineHeight: 1.2, cursorStyle: "bar", cursorBlink: true });
  const options = terminalOptions(appearance, FALLBACK_TOKENS);
  assert.equal(options.fontSize, 15);
  assert.equal(options.lineHeight, 1.2);
  assert.equal(options.cursorStyle, "bar");
  assert.equal(options.cursorBlink, true);
  assert.equal(options.macOptionClickForcesSelection, true);
  assert.equal("fontSize" in terminalOptions(appearance, FALLBACK_TOKENS, { fontSize: false }), false);
  assert.equal(options.allowTransparency, false);
  assert.match(options.theme.background, /^#[0-9a-f]{6}$/);
});

test("KAI-223: under Liquid Glass terminals paint no background, a theme of the other mode keeps its own see-through, and text stays opaque", () => {
  for (const theme of ["kairos", "dracula", "paper"]) {
    const appearance = normalizeAppearance({ theme });
    const solid = terminalOptions(appearance, FALLBACK_TOKENS).theme;
    const options = terminalOptions(appearance, { ...FALLBACK_TOKENS, glass: 0.343 });
    assert.equal(options.allowTransparency, true);
    assert.match(options.theme.background, theme !== "paper" ? /, 0\)$/ : /^rgba\(\d+, \d+, \d+, 0\.343\)$/, theme);
    assert.equal(options.theme.foreground, solid.foreground);
    assert.equal(options.theme.cursorAccent, solid.cursorAccent);
  }
  const custom = normalizeAppearance({ theme: "kairos", colors: { background: "#232323" } });
  assert.match(terminalOptions(custom, { ...FALLBACK_TOKENS, glass: 0.65 }).theme.background, /, 0\)$/, "a custom dark background takes the window's tint");
  assert.equal(terminalOptions(normalizeAppearance({}), { ...FALLBACK_TOKENS, glass: 1 }).allowTransparency, false, "100% is solid");
});

test("writes persist per device and reach every listener; reset restores the defaults", () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  try {
    const seen = [];
    const watch = onAppearanceChange((a) => seen.push(a));
    writeAppearance({ fontSize: 16, colors: { cursor: "#00ff00" } });
    writeAppearance({ theme: "midnight" });
    assert.equal(readAppearance().fontSize, 16);
    assert.equal(readAppearance().theme, "midnight");
    assert.equal(readAppearance().colors.cursor, "#00ff00", "a later write keeps earlier color overrides");
    assert.equal(JSON.parse(store.get(APPEARANCE_KEY)).fontSize, 16);
    assert.deepEqual(seen.map((a) => a.theme), ["kairos", "midnight"]);
    resetAppearance();
    assert.deepEqual(readAppearance(), DEFAULT_APPEARANCE);
    assert.equal(store.has(APPEARANCE_KEY), false);
    assert.equal(seen.length, 3);
    watch.dispose();
    writeAppearance({ fontSize: 12 });
    assert.equal(seen.length, 3);
    store.set(APPEARANCE_KEY, "{not json");
    assert.deepEqual(readAppearance(), DEFAULT_APPEARANCE);
  } finally {
    delete globalThis.localStorage;
  }
});
