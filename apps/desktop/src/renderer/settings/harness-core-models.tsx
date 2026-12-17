// KAI-127 lane 1: Focus Queue's CoreAgentProviderPicker and CoreAgentModelRows
// (PlacementSettingsView.swift) for Kairos's core agents, moved from the old Settings sheet's
// CoreModelRows. Kairos stores one model and effort per core agent, not per provider, so a chosen
// provider shows its one row; an unset picker shows the model it falls back to.
import type { CoreProvider } from "../api/core-agents.js";
import { CORE_PROVIDER_LABEL, coreEffortChoices, coreModelChoices, coreStartEffort } from "./harness-core-agents.js";
import { useLiveModels } from "../model-catalog.js";
import { SettingRow } from "./primitives.js";

/** "Run placement on": a provider picker, with an optional first choice that follows another setting. */
export function CoreProviderPicker(props: {
  title: string; value: CoreProvider | null; follow?: { label: string } | undefined; disabled: boolean; onChange(next: CoreProvider | null): void;
}) {
  return (
    <SettingRow label={props.title}>
      <select aria-label={props.title} value={props.value ?? ""} disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.value === "" ? null : e.target.value as CoreProvider)}>
        {props.follow !== undefined ? <option value="">{props.follow.label}</option> : null}
        {(["claude", "codex", "copilot"] as const).map((p) => <option key={p} value={p}>{CORE_PROVIDER_LABEL[p]}</option>)}
      </select>
    </SettingRow>
  );
}

/**
 * The provider's name over its model and effort pickers. KAI-184 (the maintainer, 2026-12-10): no blank
 * "Default" choice; an unset key shows the concrete model and effort kairosd runs (the fallback).
 */
export function CoreModelRows(props: {
  /** Lowercase noun for accessibility labels, such as "placement". */
  purpose: string;
  provider: CoreProvider; model: string | null; effort: string | null;
  fallbackModel: string; fallbackEffort: string | null; disabled: boolean;
  onModel(model: string | null): void; onEffort(effort: string | null): void;
}) {
  useLiveModels(); // KAI-242
  const label = CORE_PROVIDER_LABEL[props.provider];
  const model = props.model ?? props.fallbackModel;
  const efforts = coreEffortChoices(props.provider, model);
  const effort = props.effort ?? props.fallbackEffort ?? coreStartEffort(props.provider, model);
  return (
    <div className="settings-core-models">
      <span className="settings-core-provider">{label}</span>
      <div className="settings-core-pickers">
        <select aria-label={`${label} ${props.purpose} model`} value={model} disabled={props.disabled}
          onChange={(e) => props.onModel(e.target.value)}>
          {coreModelChoices(props.provider, [props.fallbackModel, props.model]).map((m) => <option key={m.model} value={m.model}>{m.label}</option>)}
        </select>
        {efforts.length > 0 ? (
          <select aria-label={`${label} ${props.purpose} effort`} className="settings-effort" value={effort ?? ""} disabled={props.disabled}
            onChange={(e) => props.onEffort(e.target.value)}>
            {efforts.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
          </select>
        ) : null}
      </div>
    </div>
  );
}
