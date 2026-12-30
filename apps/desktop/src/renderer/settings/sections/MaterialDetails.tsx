// KAI-352: what opens under Style for Cotton Letterpress and Smoked Jade: the main color.
import { useEffect, useSyncExternalStore } from "react";
import { DEFAULT_MATERIALS, MATERIAL_COLORS, materialPrefs, type MaterialId } from "../../theme/material-prefs.js";
import { SettingCaption } from "../primitives.js";

export function MaterialDetails(props: { id: MaterialId }) {
  const read = () => materialPrefs.current;
  const color = useSyncExternalStore((listener) => materialPrefs.subscribe(listener), read, read)[props.id];
  useEffect(() => { materialPrefs.refresh(); }, []);
  const presets = MATERIAL_COLORS[props.id], custom = !presets.some((p) => p.color === color);
  return (
    <div className="water-details">
      <div className="water-fish" role="radiogroup" aria-label="Main color">
        <span className="material-label">Main color</span>
        {presets.map((p) => (
          <button key={p.color} type="button" role="radio" aria-checked={p.color === color} aria-label={p.label} title={p.label}
            className={`hl-swatch${p.color === color ? " on" : ""}`} style={{ background: p.color }} onClick={() => materialPrefs.update(props.id, p.color)} />
        ))}
        <label className={`hl-swatch hl-custom${custom ? " on" : " unset"}`} title="Any color" style={custom ? { background: color } : undefined}>
          <input type="color" aria-label="Custom main color" value={color} onChange={(e) => materialPrefs.update(props.id, e.target.value)} />
        </label>
        {color !== DEFAULT_MATERIALS[props.id]
          ? <button type="button" className="appearance-link" onClick={() => materialPrefs.update(props.id, DEFAULT_MATERIALS[props.id])}>Reset</button> : null}
      </div>
      <SettingCaption>
        {props.id === "jade"
          ? "Tints the panes and the stone, in light and dark. The veins and the light behind them stay green."
          : "Tints the paper, in light and dark. Selection is inked in your Highlight color."}
        {" It replaces Background while this style is on."}
      </SettingCaption>
    </div>
  );
}
