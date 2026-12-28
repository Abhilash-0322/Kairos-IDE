// KAI-352: Settings › Appearance › Pane glow (theme/glow-prefs.ts).
// Lets the user tune the directional under-light glow that replaces flat 1px highlight borders:
// color (match Highlight color, preset swatch, or custom hex + optional dual-tone second stop),
// intensity slider with presets, light style (Underlight, Halo, Horizon, Spotlight), and companion
// visual cues (subtle pane lift, inner light wash, Orchestrator breathing pulse, dim inactive panes).
import { useEffect, useSyncExternalStore, type CSSProperties } from "react";
import { tokensFor } from "../../theme/background-theme.js";
import {
  DEFAULT_GLOW_PREFS, GLOW_COLOR_PRESETS, GLOW_INTENSITY_MAX, GLOW_INTENSITY_MIN,
  GLOW_INTENSITY_PRESETS, GLOW_STYLES, glowPrefs, glowTokensFor, sameGlowPrefs,
  type GlowPrefs,
} from "../../theme/glow-prefs.js";
import { highlightTokensFor } from "../../theme/highlight-color.js";
import { useBackgroundChoice, useHighlightChoice } from "../appearance-editor.js";
import { SettingCaption, SettingToggle } from "../primitives.js";
import { useShownMode } from "./BackgroundPicker.js";

function useGlowPrefs(): [GlowPrefs, (patch: Partial<GlowPrefs>) => void] {
  const read = () => glowPrefs.current;
  const current = useSyncExternalStore((listener) => glowPrefs.subscribe(listener), read, read);
  return [current, (patch) => glowPrefs.update(patch)];
}

/** Miniature live stage demonstrating unfocused, focused, and Orchestrator panes plus a selected card. */
export function GlowPreview(props: { prefs: GlowPrefs }) {
  const [background] = useBackgroundChoice();
  const [highlight] = useHighlightChoice();
  const shown = useShownMode();
  const neutral = tokensFor(background, shown);
  const hl = highlightTokensFor(highlight, shown, background);
  const glow = glowTokensFor(props.prefs, shown);
  const style = {
    ...Object.fromEntries(Object.entries(neutral).map(([k, v]) => [`--fq-${k}`, v])),
    ...Object.fromEntries(Object.entries(hl).map(([k, v]) => [`--fq-${k}`, v])),
    ...glow,
    "--sv-orchestrator": "#5e5ce6",
  } as CSSProperties;

  return (
    <div
      className="glow-preview"
      style={style}
      data-preview-lift={props.prefs.paneLift && props.prefs.intensity > 0 ? "on" : undefined}
      data-preview-wash={props.prefs.innerWash && props.prefs.intensity > 0 ? "on" : undefined}
      data-preview-dim={props.prefs.dimInactive && props.prefs.intensity > 0 ? "on" : undefined}
      data-preview-pulse={props.prefs.orchestratorPulse && props.prefs.intensity > 0 ? "on" : undefined}
      aria-hidden="true"
    >
      <div className="glow-preview-tabbar">
        <span className="glow-preview-tab on">Supervise</span>
        <span className="glow-preview-tab">Review</span>
        <span className="glow-preview-tab">Prototype</span>
      </div>
      <div className="glow-preview-stage">
        <div className="glow-preview-pane idle">
          <div className="glow-preview-head">KAI-301 · Idle</div>
          <div className="glow-preview-lines"><i /><i /></div>
        </div>
        <div className="glow-preview-pane focused">
          <div className="glow-preview-head">KAI-352 · Focused</div>
          <div className="glow-preview-lines"><i /><i /></div>
        </div>
        <div className="glow-preview-pane orchestrator">
          <div className="glow-preview-head"><span>KAI-353</span><b>ORCH</b></div>
          <div className="glow-preview-lines"><i /><i /></div>
        </div>
      </div>
    </div>
  );
}

export function GlowPicker() {
  const [prefs, update] = useGlowPrefs();
  const [highlight] = useHighlightChoice();
  const [background] = useBackgroundChoice();
  const shown = useShownMode();
  useEffect(() => { glowPrefs.refresh(); }, []);

  const accentHex = highlightTokensFor(highlight, shown, background).accent;
  const isCustom = prefs.colorMode === "custom";
  const customInputValue = prefs.customColor ?? accentHex;
  const secondaryInputValue = prefs.secondaryColor ?? customInputValue;
  const isDefault = sameGlowPrefs(prefs, DEFAULT_GLOW_PREFS);

  return (
    <div className="glow-picker">
      <div className="glow-picker-head">
        <div className="bg-picker-heading">
          <span>Pane glow &amp; highlights</span>
          <SettingCaption>
            Replaces flat borders with a subtle light underneath focused panes, selected task cards, active tabs, and the Orchestrator.
          </SettingCaption>
        </div>
        {!isDefault ? (
          <button type="button" className="appearance-link" onClick={() => glowPrefs.reset()}>Reset glow</button>
        ) : null}
      </div>

      <GlowPreview prefs={prefs} />

      <div className="glow-control-group">
        <div className="glow-row-label">
          <span>Light style</span>
        </div>
        <div className="glow-styles" role="radiogroup" aria-label="Glow style">
          {GLOW_STYLES.map((opt) => {
            const on = prefs.style === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={on}
                title={opt.detail}
                className={`glow-style-option${on ? " on" : ""}`}
                onClick={() => update({ style: opt.id })}
              >
                <span className={`glow-style-chip style-${opt.id}`} aria-hidden="true" />
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="glow-control-group">
        <div className="glow-row-label">
          <span>Glow intensity</span>
          <output aria-live="polite">{prefs.intensity}%</output>
        </div>
        <div className="glow-intensity-row">
          <input
            type="range"
            aria-label="Glow intensity"
            min={GLOW_INTENSITY_MIN}
            max={GLOW_INTENSITY_MAX}
            step={5}
            value={prefs.intensity}
            onChange={(e) => update({ intensity: Number(e.target.value) })}
          />
          <div className="glow-preset-chips">
            {GLOW_INTENSITY_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className={`glow-chip${prefs.intensity === preset.value ? " on" : ""}`}
                onClick={() => update({ intensity: preset.value })}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="glow-control-group">
        <div className="glow-row-label">
          <span>Glow color</span>
          <span className="hl-name">
            {!isCustom ? "Matching Highlight color" : (prefs.customColor ?? "")}
          </span>
        </div>
        <div className="hl-row">
          <button
            type="button"
            className={`glow-chip${!isCustom ? " on" : ""}`}
            aria-pressed={!isCustom}
            onClick={() => update({ colorMode: "match" })}
          >
            Match highlight
          </button>
          <div className="hl-swatches" role="radiogroup" aria-label="Glow color">
            {GLOW_COLOR_PRESETS.map((preset) => {
              const on = isCustom && prefs.customColor === preset.hex.toLowerCase();
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-label={`Glow ${preset.label}`}
                  title={preset.label}
                  className={`hl-swatch${on ? " on" : ""}`}
                  style={{ background: preset.hex }}
                  onClick={() => update({ colorMode: "custom", customColor: preset.hex.toLowerCase() })}
                />
              );
            })}
            <label
              className={`hl-swatch hl-custom${isCustom && !GLOW_COLOR_PRESETS.some((p) => p.hex.toLowerCase() === prefs.customColor) ? " on" : ""}${prefs.customColor === null ? " unset" : ""}`}
              title="Custom glow color"
              style={prefs.customColor === null ? undefined : { background: prefs.customColor }}
            >
              <input
                type="color"
                aria-label="Custom glow color"
                value={customInputValue}
                onClick={() => { if (prefs.customColor !== null) update({ colorMode: "custom" }); }}
                onChange={(e) => update({ colorMode: "custom", customColor: e.target.value.toLowerCase() })}
              />
            </label>
          </div>
        </div>
        <div className="glow-secondary-row">
          <label className="glow-secondary-field">
            <span>Gradient tint</span>
            <input
              type="color"
              aria-label="Secondary gradient glow color"
              value={secondaryInputValue}
              onChange={(e) => update({ secondaryColor: e.target.value.toLowerCase() })}
            />
            <code>{prefs.secondaryColor ?? "Auto"}</code>
          </label>
          {prefs.secondaryColor !== null ? (
            <button type="button" className="appearance-link" onClick={() => update({ secondaryColor: null })}>Use auto gradient</button>
          ) : (
            <SettingCaption>Blends automatically into a soft secondary hue.</SettingCaption>
          )}
        </div>
      </div>

      <div className="glow-effects">
        <SettingToggle
          label="Subtle pane lift"
          checked={prefs.paneLift}
          detail="Slightly enlarges and elevates the focused pane and selected task card so they sit just above neighbors."
          onChange={(paneLift) => update({ paneLift })}
        />
        <SettingToggle
          label="Ambient light wash"
          checked={prefs.innerWash}
          detail="Adds a faint radial gradient sheen inside selected cards, agent rows, and the bottom edge of focused panes."
          onChange={(innerWash) => update({ innerWash })}
        />
        <SettingToggle
          label="Orchestrator breathing glow"
          checked={prefs.orchestratorPulse}
          detail="Gently pulses the under-light beneath the pane the Orchestrator is watching (respects Reduce Motion)."
          onChange={(orchestratorPulse) => update({ orchestratorPulse })}
        />
        <SettingToggle
          label="Dim inactive panes"
          checked={prefs.dimInactive}
          detail="Softly dims unfocused Supervise panes while a task/agent is active or the Orchestrator is working."
          onChange={(dimInactive) => update({ dimInactive })}
        />
      </div>
    </div>
  );
}
