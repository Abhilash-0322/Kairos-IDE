// KAI-128 lane 3: the ruler (day and time labels, the "now" capsule) and the grid behind the
// lanes (day and hour lines, the now line): Focus Queue's ScheduleRuler and ScheduleGrid. Only
// the marks inside `visible` are drawn, so a long, zoomed-in window stays a few dozen nodes.
import { dayLabel, rulerLabel, rulerMarks, type TimeWindow } from "@kairos/domain/schedule";
import { METRICS } from "./layout.js";

export function Ruler(props: { window: TimeWindow; visible: TimeWindow; pxPerMs: number; now: number; zone: string; width: number }) {
  const { window: win, pxPerMs, now, zone } = props;
  const x = (at: number): number => (at - win.start) * pxPerMs;
  const marks = rulerMarks(props.visible, pxPerMs, zone);
  // The first day mark of the whole window, not only the visible part, decides the left label.
  const firstDay = rulerMarks({ start: win.start, end: Math.min(win.end, win.start + 86_400_000 * 2) }, 1e-9, zone).find((m) => m.isDay);
  const nowX = x(now);
  const nearDay = rulerMarks({ start: now - 90 / pxPerMs, end: now + 90 / pxPerMs }, 1e-9, zone).some((m) => m.isDay);
  return (
    <div className="sch-ruler" style={{ width: props.width, height: METRICS.rulerHeight }} aria-hidden="true">
      {firstDay === undefined || x(firstDay.at) >= 90 ? <span className="sch-mark day" style={{ left: 3 }}>{dayLabel(win.start, zone)}</span> : null}
      {!nearDay ? <span className="sch-mark day sch-today" style={{ left: nowX - 7 }}>{dayLabel(now, zone)}</span> : null}
      {marks.map((m) => (
        <span key={m.at} className={`sch-mark${m.isDay ? " day" : ""}`} style={{ left: x(m.at) + 3 }}>{rulerLabel(m, zone)}</span>
      ))}
      <span className="sch-now-capsule" style={{ left: nowX - 10 }}>now</span>
    </div>
  );
}

export function Grid(props: { window: TimeWindow; visible: TimeWindow; pxPerMs: number; now: number; zone: string; top: number; height: number; width: number }) {
  const { window: win, pxPerMs } = props;
  const marks = rulerMarks(props.visible, pxPerMs, props.zone);
  return (
    <div className="sch-grid" style={{ top: props.top, height: props.height, width: props.width }} aria-hidden="true">
      {marks.map((m) => <span key={m.at} className={`sch-gridline${m.isDay ? " day" : ""}`} style={{ left: (m.at - win.start) * pxPerMs }} />)}
      <span className="sch-now-line" style={{ left: (props.now - win.start) * pxPerMs }} />
    </div>
  );
}
