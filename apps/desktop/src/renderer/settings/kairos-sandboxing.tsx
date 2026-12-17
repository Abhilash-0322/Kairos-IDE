// Kairos OS sandboxing is a separate, post-MVP feature (master plan B7/M9).
// Provider permission choices must never imply that Kairos confines agent commands.
import { SettingCaption, SettingsSection } from "./primitives.js";

export const KAIROS_SANDBOX_DETAIL = "Kairos-level limits on agent access to files, networks, and processes, separate from each provider's own permissions.";
export const KAIROS_SANDBOX_STATUS = "Not available yet. Kairos does not add an OS sandbox to agent sessions. Provider permission rules and any provider-enabled sandbox still apply.";

export function KairosSandboxSettings() {
  return (
    <SettingsSection title="Kairos sandboxing" badge="Planned" detail={KAIROS_SANDBOX_DETAIL}>
      <SettingCaption>{KAIROS_SANDBOX_STATUS}</SettingCaption>
    </SettingsSection>
  );
}

/** Shared by New Task and New Agent; no setting or launch option exists before enforcement. */
export function KairosSandboxLaunchStatus() {
  return <small className="fq-hint" title={KAIROS_SANDBOX_STATUS}>Kairos sandboxing: not available yet</small>;
}
