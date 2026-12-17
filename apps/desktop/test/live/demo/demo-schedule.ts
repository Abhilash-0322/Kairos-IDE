// KAI-128 lane 3: the Schedule page over the demo workbench (`?schedule=1`). The real mount is
// lane 4's (App.tsx); until it lands this renders SchedulePage into .shell-content — the same
// positioned container AppShell gives the task map — with data read through the demo bridge, so
// the screenshot harness can drive the page. Reload re-reads; retime, cancel, and the report
// retime call the demo daemon's schedule.* and report.schedule_set handlers.
import { createElement as h, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { hostBridge } from "../../../src/renderer/bridge.js";
import { reportErrorText } from "../../../src/renderer/api/reports.js";
import { SchedulePage } from "../../../src/renderer/schedule/SchedulePage.js";
import type { Build, Outcome, Schedule, ScheduleData, ScheduleRun } from "../../../src/renderer/schedule/contract.js";
import type { ReportRun, ReportSchedule } from "../../../src/renderer/api/reports.js";
import { uuidv7 } from "../../../src/renderer/uuid.js";

const EMPTY: ScheduleData = { loaded: false, error: null, unsupported: false, schedules: [], runs: [], reportSchedules: [], reportRuns: [] };

async function loadData(): Promise<ScheduleData> {
  const bridge = hostBridge();
  const list = (await bridge.ksp.call("schedule.list", { limit: 200, runs_limit: 300 })) as { schedules: Schedule[]; runs: ScheduleRun[]; builds?: Build[] };
  const reports = (await bridge.ksp.call("report.schedules", {})) as { schedules: ReportSchedule[] };
  const runs = (await bridge.ksp.call("report.list", { limit: 200 })) as { reports: ReportRun[] };
  return {
    loaded: true, error: null, unsupported: false,
    schedules: list.schedules ?? [], runs: list.runs ?? [], builds: list.builds ?? [],
    reportSchedules: reports.schedules ?? [],
    reportRuns: (runs.reports ?? []).filter((r) => r.trigger === "scheduled"),
  };
}

async function mutation<T>(type: string, body: Record<string, unknown>, pick: (response: Record<string, unknown>) => T): Promise<Outcome<T>> {
  try {
    const response = (await hostBridge().ksp.call(type, { command_id: uuidv7(), ...body })) as Record<string, unknown>;
    return { ok: true, value: pick(response) };
  } catch (error) {
    return { ok: false, error: reportErrorText(error), code: typeof error === "object" && error !== null && "code" in error ? String(error.code) : "E_UNKNOWN" };
  }
}

function DemoSchedule(props: { projects: ReadonlyArray<{ id: string; name: string }>; selectedProjectId: string | null; close: () => void }) {
  const [data, setData] = useState<ScheduleData>(EMPTY);
  const reload = useCallback(() => {
    loadData().then(setData, (error: unknown) => setData((d) => ({ ...d, loaded: true, error: reportErrorText(error) })));
  }, []);
  useEffect(() => { reload(); }, [reload]);
  const actions = {
    reload,
    retime: (scheduleId: string, fireAtMs: number) => {
      const row = data.schedules.find((s) => s.id === scheduleId);
      return mutation("schedule.retime", { schedule_id: scheduleId, fire_at: new Date(fireAtMs).toISOString(), revision: row?.revision ?? 0 }, (r) => r["schedule"] as Schedule);
    },
    cancel: (scheduleId: string) => {
      const row = data.schedules.find((s) => s.id === scheduleId);
      return mutation("schedule.cancel", { schedule_id: scheduleId, revision: row?.revision ?? 0 }, (r) => r["schedule"] as Schedule);
    },
    retimeReport: (reportScheduleId: string, atMinute: number, weekday: number | null) => {
      const row = data.reportSchedules.find((r) => r.id === reportScheduleId);
      const schedule = { id: reportScheduleId, kind: row?.kind, scope: row?.scope, cadence: row?.cadence, at_minute: atMinute, weekday, enabled: row?.enabled ?? true, params: row?.params ?? {} };
      return mutation("report.schedule_set", { schedule }, (r) => r["schedule"] as ReportSchedule);
    },
  };
  return h(SchedulePage, { data, actions, projects: props.projects, selectedProjectId: props.selectedProjectId, openTask: () => {}, close: props.close });
}

/** Mounts the page once `.shell-content` exists (the app renders after the demo bridge answers). */
export function mountScheduleDemo(): void {
  const host = document.querySelector(".shell-content");
  if (host === null || host.querySelector(".schedule-page") !== null) {
    if (host === null) setTimeout(mountScheduleDemo, 100);
    return;
  }
  const div = document.createElement("div");
  host.appendChild(div);
  const root = createRoot(div);
  const close = () => setTimeout(() => { root.unmount(); div.remove(); }, 0);
  void (hostBridge().ksp.call("project.list", { cursor: null, limit: 100 }) as Promise<{ projects: { project_id: string; name: string }[] }>).then((list) => {
    const projects = (list.projects ?? []).map((p) => ({ id: p.project_id, name: p.name }));
    root.render(h(DemoSchedule, { projects, selectedProjectId: projects[0]?.id ?? null, close }));
  }, (error: unknown) => {
    console.error("demo-schedule: project.list failed", error);
    root.render(h(DemoSchedule, { projects: [], selectedProjectId: null, close }));
  });
}
