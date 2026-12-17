// KAI-295: Settings › Harness Configs › Task cleaner. A button starts kairosd's cleaner over every
// project's open tasks; the report under it lists the tasks it wants an answer on (Archive or Keep)
// and the ones it archived (Undo). The report is kairosd's, so it survives leaving Settings. The
// page asks for it when it opens and every two seconds while a run is going, never otherwise.
import { useCallback, useEffect, useRef, useState } from "react";
import { cleanerStatus, decideCleaner, loadCleanerReport, runCleaner, type CleanerItem, type CleanerReport } from "../api/cleaner.js";
import { CLEANER_DEFAULTS, coreModelPatch } from "./harness-core-agents.js";
import { CoreModelRows, CoreProviderPicker } from "./harness-core-models.js";
import type { SettingsContext } from "./model.js";
import { SettingCaption, SettingRow, SettingsSection } from "./primitives.js";

export const CLEANER_DETAIL = "One model call per project reads your open tasks, their agents' logs and the commits that name them. It archives the ones that are clearly finished or no longer relevant, and asks you about the doubtful ones. Pinned and scheduled tasks and tasks changed in the last hour are left alone, and a task with a running agent is never archived without your yes.";
const POLL_MS = 2_000;

export function TaskCleanerSection(props: { ctx: SettingsContext }) {
  const { bridge, settings: s, disabled, change } = props.ctx;
  const provider = s?.["cleaner.provider"] ?? "claude";
  const defaults = CLEANER_DEFAULTS[provider];
  const [report, setReport] = useState<CleanerReport | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const ask = useCallback(async (call: () => Promise<CleanerReport>) => {
    try {
      const next = await call();
      if (mounted.current) { setReport(next); setProblem(null); }
    } catch (error) {
      if (mounted.current) setProblem((error as Error).message);
    }
  }, []);
  const act = async (call: () => Promise<CleanerReport>) => { setBusy(true); await ask(call); if (mounted.current) setBusy(false); };

  useEffect(() => { void ask(() => loadCleanerReport(bridge)); }, [ask, bridge]);
  const running = report?.running === true;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void ask(() => loadCleanerReport(bridge)), POLL_MS);
    return () => clearInterval(timer);
  }, [ask, bridge, running]);

  return (
    <SettingsSection title="Task cleaner" detail={CLEANER_DETAIL}>
      <CoreProviderPicker title="Run the cleaner on" value={provider} disabled={disabled}
        onChange={(p) => { if (p !== null) change({ "cleaner.provider": p, "cleaner.model": null, "cleaner.effort": null }); }} />
      <CoreModelRows purpose="task cleaner" provider={provider} model={s?.["cleaner.model"] ?? null} effort={s?.["cleaner.effort"] ?? null}
        fallbackModel={defaults.model} fallbackEffort={defaults.effort} disabled={disabled}
        onModel={(model) => change(coreModelPatch("cleaner", provider, model, s?.["cleaner.effort"] ?? defaults.effort, defaults.model))} onEffort={(effort) => change({ "cleaner.effort": effort })} />
      <SettingRow label="Clean up every project's open tasks" detail={<span role="status">{cleanerStatus(report)}</span>}>
        <button type="button" disabled={running || busy} onClick={() => void act(() => runCleaner(bridge))}>{running ? "Cleaning up…" : "Clean up tasks"}</button>
      </SettingRow>
      {problem !== null ? <SettingCaption tone="warning">{problem}</SettingCaption> : null}
      {report !== null ? <CleanerReportView report={report} disabled={busy || running} onDecide={(ids, archive) => void act(() => decideCleaner(bridge, ids, archive))} /> : null}
    </SettingsSection>
  );
}

/** The interactive report: the questions first, then what was archived, folded away. */
export function CleanerReportView(props: { report: CleanerReport; disabled: boolean; onDecide(taskIds: string[], archive: boolean): void }) {
  const { report, disabled, onDecide } = props;
  const asked = report.items.filter((i) => i.outcome === "ask");
  const archived = report.items.filter((i) => i.outcome === "archived");
  const row = (item: CleanerItem) => (
    <li key={item.task_id} className="settings-cleaner-item">
      <div className="settings-cleaner-text">
        <span><strong>{item.key}</strong> {item.title}</span>
        <small>{item.project_name} · {item.reason}</small>
      </div>
      {item.outcome === "ask" ? (
        <div className="settings-cleaner-actions">
          <button type="button" aria-label={`Archive ${item.key}`} disabled={disabled} onClick={() => onDecide([item.task_id], true)}>Archive</button>
          <button type="button" aria-label={`Keep ${item.key}`} disabled={disabled} onClick={() => onDecide([item.task_id], false)}>Keep</button>
        </div>
      ) : <div className="settings-cleaner-actions"><button type="button" aria-label={`Undo archiving ${item.key}`} disabled={disabled} onClick={() => onDecide([item.task_id], false)}>Undo</button></div>}
    </li>
  );
  return (
    <>
      {report.error !== null ? <SettingCaption tone="warning">Part of the run failed: {report.error}</SettingCaption> : null}
      {asked.length > 0 ? (
        <div className="settings-cleaner-group">
          <div className="settings-cleaner-head">
            <span>Archive these? ({asked.length})</span>
            {asked.length > 1 ? <button type="button" disabled={disabled} onClick={() => onDecide(asked.map((i) => i.task_id), true)}>Archive all</button> : null}
          </div>
          <ul className="settings-cleaner-list" aria-label="Tasks to decide">{asked.map(row)}</ul>
        </div>
      ) : null}
      {report.held_back > 0 ? <SettingCaption>{report.held_back} more doubtful {report.held_back === 1 ? "task was" : "tasks were"} left out. Clean up again to see {report.held_back === 1 ? "it" : "them"}.</SettingCaption> : null}
      {archived.length > 0 ? (
        <details className="settings-cleaner-group">
          <summary>Archived ({archived.length})</summary>
          <ul className="settings-cleaner-list" aria-label="Archived tasks">{archived.map(row)}</ul>
        </details>
      ) : null}
    </>
  );
}
