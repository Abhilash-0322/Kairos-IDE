// Settings › Appearance › Style: chooses the surface treatment layered on top of the selected
// Background color: Standard, Liquid Glass, Dark Water with its three themes, Cotton Letterpress,
// and Smoked Jade.
import { useEffect, useSyncExternalStore } from "react";
import { glassOpacityOf, neutralTokens, tokensFor } from "../../theme/background-theme.js";
import { SURFACE_STYLES, surfaceStylePrefs, type SurfaceStyleId } from "../../theme/surface-style.js";
import { useBackgroundChoice } from "../appearance-editor.js";
import { isMaterial, materialBackground, materialPrefs } from "../../theme/material-prefs.js";
import { DEFAULT_WATER, waterTokens } from "../../theme/water-prefs.js";
import { SettingCaption } from "../primitives.js";
import { BackgroundPreview, GlassOpacity, useShownMode } from "./BackgroundPicker.js";
import { MaterialDetails } from "./MaterialDetails.js";
import { WaterDetails } from "./WaterDetails.js";

function useSurfaceStyle(): [SurfaceStyleId, (next: SurfaceStyleId) => void] {
  const read = () => surfaceStylePrefs.current;
  const current = useSyncExternalStore((listener) => surfaceStylePrefs.subscribe(listener), read, read);
  return [current, (next) => surfaceStylePrefs.update(next)];
}

export function StylePicker() {
  const [style, setStyle] = useSurfaceStyle();
  const [background] = useBackgroundChoice();
  const shown = useShownMode();
  const tokens = tokensFor(background, shown);
  const readMaterials = () => materialPrefs.current;
  const materials = useSyncExternalStore((listener) => materialPrefs.subscribe(listener), readMaterials, readMaterials);
  const drawn = (id: SurfaceStyleId) =>
    isMaterial(id) ? neutralTokens(materialBackground(materials[id], shown)) : id === "dark-water" ? waterTokens(DEFAULT_WATER) : tokens;

  useEffect(() => { surfaceStylePrefs.refresh(); }, []);

  return (
    <div className="bg-picker style-picker">
      <div className="bg-picker-heading">
        <span>Style</span>
        <SettingCaption>
          Surface treatment over your chosen background color. Liquid Glass shows the apps behind on macOS. Dark Water has three themes of its own; Cotton Letterpress and Smoked Jade take a main color.
        </SettingCaption>
      </div>
      <div className="bg-grid" role="radiogroup" aria-label="Surface style">
        {SURFACE_STYLES.map((item) => {
          const on = style === item.id;
          return (
            <button key={item.id} type="button" role="radio" aria-checked={on}
              className={`bg-option style-option${on ? " on" : ""}`}
              title={item.detail} onClick={() => setStyle(item.id)}>
              <BackgroundPreview tokens={drawn(item.id)} glass={item.glass === true} glassOpacity={glassOpacityOf(background)} />
              <span className="bg-option-label">{item.label}</span>
            </button>
          );
        })}
      </div>
      {style === "glass" ? <GlassOpacity choice={background} /> : null}
      {style === "dark-water" ? <WaterDetails /> : null}
      {isMaterial(style) ? <MaterialDetails id={style} /> : null}
    </div>
  );
}
