// KAI-127 lane 2: applies Settings › Appearance before the first render, in every window this
// bundle loads (the workbench and the compact queue), and follows a change made in another
// window: localStorage's storage event fires in the windows that did not write it.
// KAI-131: the background colors (background-theme.ts) and the highlight color (highlight-color.ts)
// apply and follow the same way; the highlight's link color is fitted to the background, so it is
// rewritten whenever the background changes.
import { appearancePrefs } from "./appearance-prefs.js";
import { backgroundPrefs } from "./background-theme.js";
import { glowPrefs } from "./glow-prefs.js";
import { highlightPrefs } from "./highlight-color.js";
import { fishPatterns } from "./fish-patterns.js";
import { isMaterial, materialPrefs, startMaterialLayer } from "./material-prefs.js";
import { startMetalDrift } from "./metal-drift.js";
import { surfaceStylePrefs } from "./surface-style.js";
import { startWaterLayer } from "./water-layer.js";
import { waterPrefs, waterPolarity } from "./water-prefs.js";

// KAI-352: Dark Water brings its own colors (dark for hadal/abyss/lagoon, light for sand).
const applyWater = () => {
  const on = surfaceStylePrefs.current === "dark-water";
  waterPrefs.setActive(on);
  appearancePrefs.force(on ? waterPolarity(waterPrefs.current) : null);
};

// Letterpress and jade bring their own background, fitted to one main color.
const applyMaterial = () => {
  const style = surfaceStylePrefs.current;
  materialPrefs.setActive(isMaterial(style) ? style : null);
  backgroundPrefs.setOverride(materialPrefs.background);
};

appearancePrefs.apply();
surfaceStylePrefs.apply();
applyMaterial();
backgroundPrefs.setGlassStyle(surfaceStylePrefs.current === "glass");
backgroundPrefs.apply();
highlightPrefs.apply();
glowPrefs.apply();
applyWater();
startWaterLayer();
startMaterialLayer(appearancePrefs);
startMetalDrift();
surfaceStylePrefs.subscribe(applyWater);
waterPrefs.subscribe(applyWater);
surfaceStylePrefs.subscribe(applyMaterial);
materialPrefs.subscribe(applyMaterial);
surfaceStylePrefs.subscribe(() => backgroundPrefs.setGlassStyle(surfaceStylePrefs.current === "glass"));
backgroundPrefs.subscribe(() => highlightPrefs.apply());
try {
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key.startsWith("kairos.appearance")) {
      appearancePrefs.refresh();
      surfaceStylePrefs.refresh();
      backgroundPrefs.refresh();
      highlightPrefs.refresh();
      glowPrefs.refresh();
      waterPrefs.refresh();
      fishPatterns.refresh();
      materialPrefs.refresh();
    }
  });
} catch { /* No window: nothing to follow. */ }
