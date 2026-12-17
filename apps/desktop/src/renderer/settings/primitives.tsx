// KAI-127: the building blocks of Focus Queue's Settings cards (QueueSettingsView.swift
// settingsSection, groupHeading, settingToggle, featureBadge). Every settings lane builds its
// sections from these, so the tabs read as one page. Lane 1 owns this file: it may restyle and
// add props or components, but never rename or remove one.
import type { ReactNode } from "react";

/** A small grey capsule beside a section title, such as "Experimental". */
export function FeatureBadge(props: { text: string }) {
  return <span className="settings-badge">{props.text}</span>;
}

/** One card: a bold title with an optional badge, a detail line, then its controls. */
export function SettingsSection(props: { title: string; badge?: string | undefined; detail: ReactNode; id?: string | undefined; children?: ReactNode }) {
  return (
    <section className="settings-card" id={props.id} aria-label={props.title}>
      <div className="settings-card-title">
        <h3>{props.title}</h3>
        {props.badge !== undefined ? <FeatureBadge text={props.badge} /> : null}
      </div>
      <p className="settings-card-detail">{props.detail}</p>
      {props.children !== undefined ? <div className="settings-card-body">{props.children}</div> : null}
    </section>
  );
}

/** An uppercase heading that groups the cards under it, such as "Core agents". */
export function GroupHeading(props: { title: string }) {
  return <h2 className="settings-group-heading">{props.title}</h2>;
}

/** A small caption under a control. Warning tone for problems the user should act on. */
export function SettingCaption(props: { children: ReactNode; tone?: "muted" | "warning" | undefined }) {
  return <small className={props.tone === "warning" ? "settings-caption warning" : "settings-caption"}>{props.children}</small>;
}

/** A switch with its explanation underneath, for cards that hold several switches. */
export function SettingToggle(props: { label: string; badge?: string | undefined; detail?: ReactNode; checked: boolean; disabled?: boolean | undefined; ariaLabel?: string | undefined; onChange(next: boolean): void }) {
  return (
    <div className="settings-toggle">
      <label>
        <input type="checkbox" role="switch" aria-label={props.ariaLabel ?? props.label} checked={props.checked} disabled={props.disabled} onChange={(e) => props.onChange(e.target.checked)} />
        <span>{props.label}</span>
        {props.badge !== undefined ? <FeatureBadge text={props.badge} /> : null}
      </label>
      {props.detail !== undefined ? <SettingCaption>{props.detail}</SettingCaption> : null}
    </div>
  );
}

/** A labelled control in a row: the label on the left, the control on the right. */
export function SettingRow(props: { label: ReactNode; detail?: ReactNode; children: ReactNode }) {
  return (
    <div className="settings-row">
      <div className="settings-row-label">
        <span>{props.label}</span>
        {props.detail !== undefined ? <SettingCaption>{props.detail}</SettingCaption> : null}
      </div>
      <div className="settings-row-control">{props.children}</div>
    </div>
  );
}

/** Focus Queue's segmented picker: one button per choice, the chosen one raised. */
export function Segmented<T extends string>(props: { label: string; value: T; choices: readonly { value: T; label: string; title?: string }[]; disabled?: boolean | undefined; onChange(next: T): void }) {
  return (
    <div className="fq-segmented settings-segmented" role="radiogroup" aria-label={props.label}>
      {props.choices.map((choice) => (
        <button key={choice.value} type="button" role="radio" aria-checked={choice.value === props.value} className={choice.value === props.value ? "on" : ""}
          title={choice.title} disabled={props.disabled} onClick={() => props.onChange(choice.value)}>{choice.label}</button>
      ))}
    </div>
  );
}
