// KAI-352: what opens under Settings › Appearance › Style when Dark Water is chosen: its four
// waters (Hadal Black, Abyssal Trench, Bioluminescent Lagoon, and light Warm Sand), animation
// speed, optional sand color picker, glass panes, splash, and fish controls.
import { useEffect, useSyncExternalStore, type CSSProperties } from "react";
import {
  DEFAULT_SAND_COLOR, FISH_COLORS, SAND_COLORS, WATER_MOTIONS, WATER_MOTION_LABELS, WATER_THEMES,
  waterColor, waterPrefs, waterTokens, type WaterMotion, type WaterPrefs,
} from "../../theme/water-prefs.js";
import { Segmented, SettingCaption, SettingRow, SettingToggle } from "../primitives.js";
import { BackgroundPreview } from "./BackgroundPicker.js";
import { FishStudio } from "./FishStudio.js";

function useWater(): WaterPrefs {
  const read = () => waterPrefs.current;
  return useSyncExternalStore((listener) => waterPrefs.subscribe(listener), read, read);
}

const MOTION_CHOICES: readonly { value: WaterMotion; label: string; title: string }[] = WATER_MOTIONS.map((value) => ({
  value,
  label: WATER_MOTION_LABELS[value],
  title: value === "still" ? "Static water pattern between clicks" : value === "calm" ? "Slow, gentle drift of water caustics" : "Livelier current across the water layer",
}));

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
  const customFish = !FISH_COLORS.some((f) => f.color === water.fishColor);
  const customSand = !SAND_COLORS.some((s) => s.color === water.sandColor);
  const isSand = water.theme === "sand";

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
      <SettingCaption>
        Hadal Black, Abyssal Trench, and Bioluminescent Lagoon stay dark; Warm Sand is light with subtle water shadows and an adjustable sand color.
      </SettingCaption>
      {isSand ? (
        <div className="water-fish" role="radiogroup" aria-label="Sand color">
          {SAND_COLORS.map((s) => (
            <button key={s.color} type="button" role="radio" aria-checked={water.sandColor === s.color} aria-label={s.label} title={s.label}
              className={`hl-swatch${water.sandColor === s.color ? " on" : ""}`} style={{ background: s.color }}
              onClick={() => waterPrefs.update({ sandColor: s.color })} />
          ))}
          <label className={`water-fish-custom${customSand ? " on" : ""}`}>
            <input type="color" aria-label="Custom sand color" value={water.sandColor}
              onChange={(e) => waterPrefs.update({ sandColor: e.target.value.toLowerCase() })} />
            <span>Custom</span>
          </label>
          {water.sandColor !== DEFAULT_SAND_COLOR ? (
            <button type="button" className="appearance-link" onClick={() => waterPrefs.update({ sandColor: DEFAULT_SAND_COLOR })}>Reset</button>
          ) : null}
        </div>
      ) : null}
      <Slider id="water-depth" label={isSand ? "Water shadow strength" : "Darker, less water"} value={water.depth} min={0}
        onChange={(depth) => waterPrefs.update({ depth })} />
      <SettingRow label="Water animation" detail="Gentle drift of the water caustics and motes behind panes. Automatically paused while Reduce Motion is on.">
        <Segmented<WaterMotion> label="Water animation" value={water.motion} choices={MOTION_CHOICES}
          onChange={(motion) => waterPrefs.update({ motion })} />
      </SettingRow>
      <SettingToggle label="Match highlight to the water" checked={water.matchHighlight}
        detail="Off uses your Highlight color below." onChange={(matchHighlight) => waterPrefs.update({ matchHighlight })} />
      <SettingToggle label="Glass panes" checked={water.glass}
        detail="Panes, cards, and terminals become translucent so the water shows through." onChange={(glass) => waterPrefs.update({ glass })} />
      {water.glass
        ? <Slider id="water-pane-opacity" label="Pane opacity" value={water.paneOpacity} min={10} onChange={(paneOpacity) => waterPrefs.update({ paneOpacity })} />
        : null}
      <SettingToggle label="Splash on click" checked={water.splash}
        detail="Off while Reduce Motion is on." onChange={(splash) => waterPrefs.update({ splash })} />
      {water.splash ? (
        <SettingToggle label="Splash over panes" checked={water.splashOverPanes}
          detail="Off restricts click splashes to open water around panes and cards."
          onChange={(splashOverPanes) => waterPrefs.update({ splashOverPanes })} />
      ) : null}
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
          <label className={`water-fish-custom${customFish ? " on" : ""}`}>
            <input type="color" aria-label="Custom fish color" value={water.fishColor} onChange={(e) => waterPrefs.update({ fishColor: e.target.value })} />
            <span>Custom</span>
          </label>
        </div>
      ) : null}
      {water.fish ? (
        <SettingToggle label="Pixel fish" checked={water.pixelFish}
          detail="Switch the canvas and swimming fish between smooth and higher-def pixel art." onChange={(pixelFish) => waterPrefs.update({ pixelFish })} />
      ) : null}
      {water.fish ? <FishStudio color={water.fishColor} mode={water.pixelFish ? "pixel" : "smooth"} /> : null}
    </div>
  );
}
