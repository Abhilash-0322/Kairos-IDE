// KAI-352: what opens under Settings › Appearance › Style when Dark Water is chosen: its three
// waters, then the few controls they share.
import { useEffect, useSyncExternalStore, type CSSProperties } from "react";
import { FISH_COLORS, WATER_THEMES, waterColor, waterPrefs, waterTokens, type WaterPrefs } from "../../theme/water-prefs.js";
import { SettingCaption, SettingToggle } from "../primitives.js";
import { BackgroundPreview } from "./BackgroundPicker.js";
import { FishStudio } from "./FishStudio.js";

function useWater(): WaterPrefs {
  const read = () => waterPrefs.current;
  return useSyncExternalStore((listener) => waterPrefs.subscribe(listener), read, read);
}

function Slider(props: { id: string; label: string; value: number; min: number; onChange(next: number): void }) {
  return (
    <div className="bg-glass-opacity">
      <label htmlFor={props.id}>
        <span>{props.label}</span>
        <input id={props.id} type="range" min={props.min} max={100} step={5} value={props.value}
          onChange={(e) => props.onChange(Number(e.target.value))} />
        <output htmlFor={props.id}>{props.value}%</output>
      </label>
    </div>
  );
}

export function WaterDetails() {
  const water = useWater();
  useEffect(() => { waterPrefs.refresh(); }, []);
  const custom = !FISH_COLORS.some((f) => f.color === water.fishColor);
  return (
    <div className="water-details">
      <div className="bg-grid" role="radiogroup" aria-label="Dark Water theme">
        {WATER_THEMES.map((theme) => {
          const on = water.theme === theme.id;
          const drawn = { ...water, theme: theme.id };
          return (
            <button key={theme.id} type="button" role="radio" aria-checked={on} title={theme.detail}
              className={`bg-option style-option water-option${on ? " on" : ""}`} onClick={() => waterPrefs.update({ theme: theme.id })}>
              <div className="water-preview" style={{ "--water-swatch": waterColor(drawn), "--water-light": theme.highlight } as CSSProperties}>
                <BackgroundPreview tokens={waterTokens(drawn)} />
              </div>
              <span className="bg-option-label">{theme.label}</span>
            </button>
          );
        })}
      </div>
      <SettingCaption>Dark Water sets its own colors and stays dark in light mode, so Background does not apply while it is on.</SettingCaption>
      <Slider id="water-depth" label="Darker, less water" value={water.depth} min={0} onChange={(depth) => waterPrefs.update({ depth })} />
      <SettingToggle label="Match highlight to the water" checked={water.matchHighlight}
        detail="Off uses your Highlight color below." onChange={(matchHighlight) => waterPrefs.update({ matchHighlight })} />
      <SettingToggle label="Glass panes" checked={water.glass}
        detail="Panes and cards let the water show through." onChange={(glass) => waterPrefs.update({ glass })} />
      {water.glass
        ? <Slider id="water-pane-opacity" label="Pane opacity" value={water.paneOpacity} min={10} onChange={(paneOpacity) => waterPrefs.update({ paneOpacity })} />
        : null}
      <SettingToggle label="Splash on click" checked={water.splash}
        detail="Off while Reduce Motion is on." onChange={(splash) => waterPrefs.update({ splash })} />
      {water.theme === "lagoon"
        ? <SettingToggle label="Algae light up around the cursor" checked={water.wake}
            detail="Off while Reduce Motion is on." onChange={(wake) => waterPrefs.update({ wake })} />
        : null}
      <SettingToggle label="Fish" checked={water.fish}
        detail="A few fish swim under the panes." onChange={(fish) => waterPrefs.update({ fish })} />
      {water.fish ? (
        <div className="water-fish" role="radiogroup" aria-label="Fish color">
          {FISH_COLORS.map((f) => (
            <button key={f.color} type="button" role="radio" aria-checked={water.fishColor === f.color} aria-label={f.label} title={f.label}
              className={`hl-swatch${water.fishColor === f.color ? " on" : ""}`} style={{ background: f.color }}
              onClick={() => waterPrefs.update({ fishColor: f.color })} />
          ))}
          <label className={`water-fish-custom${custom ? " on" : ""}`}>
            <input type="color" aria-label="Custom fish color" value={water.fishColor} onChange={(e) => waterPrefs.update({ fishColor: e.target.value })} />
            <span>Custom</span>
          </label>
        </div>
      ) : null}
      {water.fish ? (
        <SettingToggle label="Pixel fish" checked={water.pixelFish}
          detail="Swim in pixels, and paint your own." onChange={(pixelFish) => waterPrefs.update({ pixelFish })} />
      ) : null}
      {water.fish && water.pixelFish ? <FishStudio color={water.fishColor} /> : null}
    </div>
  );
}
