// KAI-127 lane 3: hand-written SVG charts for Token analytics, standing in for Swift Charts in
// Focus Queue's TokenAnalyticsView. Colors are CSS variables (analytics.css), so the charts follow
// the light or dark theme. The day charts are keyboard-reachable: focus one and use the arrow keys.
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { axisTicks, compact, componentLabel, shortDay, stackStarts } from "./format.js";
import { dayTotal, type BarChart, type ComponentRow, type DayStack, type Series, type Slot } from "./model.js";

export const slotColor = (slot: Slot): string => (slot === "muted" ? "var(--fq-text-muted)" : `var(--an-slot-${slot % 8})`);

/** The chart's drawing width: its box's, measured, or 640 before the first layout. */
function useWidth(): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(640);
  useEffect(() => {
    const node = ref.current;
    if (node === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const next = Math.floor(entries[0]?.contentRect.width ?? 0);
      if (next > 0) setWidth(next);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

export function Legend(props: { series: readonly Series[] }) {
  return (
    <ul className="analytics-legend" aria-label="Legend">
      {props.series.map((s) => (
        <li key={s.key}><span className="analytics-swatch" style={{ background: slotColor(s.slot) }} aria-hidden="true" />{s.title}</li>
      ))}
    </ul>
  );
}

const AXIS_LEFT = 46;
const AXIS_BOTTOM = 20;
const TOP = 8;

/** Stacked bars per day, with a rule line and a tooltip on the hovered or focused day. */
export function DayBars(props: { stack: DayStack; height: number; label: string }) {
  const { stack, height } = props;
  const [ref, width] = useWidth();
  const [selected, setSelected] = useState<number | null>(null);
  const count = stack.days.length;
  const plotW = Math.max(40, width - AXIS_LEFT - 8);
  const plotH = Math.max(20, height - TOP - AXIS_BOTTOM);
  const band = plotW / Math.max(1, count);
  const barW = Math.max(2, Math.min(band * 0.7, 30));
  const max = Math.max(0, ...stack.days.map((_, i) => dayTotal(stack, i)));
  const ticks = axisTicks(max);
  const top = ticks[ticks.length - 1] ?? 1;
  const y = (v: number): number => TOP + plotH - (v / Math.max(1, top)) * plotH;
  const every = Math.max(1, Math.ceil(count / Math.max(1, Math.floor(plotW / 38))));
  const center = (i: number): number => AXIS_LEFT + band * (i + 0.5);

  const pick = (event: MouseEvent<HTMLDivElement>): void => {
    const box = event.currentTarget.getBoundingClientRect();
    const i = Math.floor((event.clientX - box.left - AXIS_LEFT) / band);
    setSelected(i >= 0 && i < count ? i : null);
  };
  const key = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const step = event.key === "ArrowLeft" ? -1 : 1;
      setSelected((i) => Math.min(count - 1, Math.max(0, (i ?? (step > 0 ? -1 : count)) + step)));
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setSelected(event.key === "Home" ? 0 : count - 1);
    } else if (event.key === "Escape") {
      setSelected(null);
    }
  };

  const day = selected === null ? null : stack.days[selected] ?? null;
  const rows = selected === null ? [] : stack.series.map((s, j) => ({ s, v: stack.values[selected]?.[j] ?? 0 })).filter((r) => r.v > 0);
  const tipLeft = selected === null ? 0 : Math.min(Math.max(center(selected), 90), width - 90);

  return (
    <div className="analytics-chart">
      <div ref={ref} className="analytics-plot" tabIndex={0} role="group"
        aria-label={`${props.label}. Use the left and right arrow keys to read each day.`}
        onMouseMove={pick} onMouseLeave={() => setSelected(null)} onKeyDown={key}
        onFocus={() => setSelected((i) => i ?? count - 1)} onBlur={() => setSelected(null)}>
        <svg width={width} height={height} role="presentation" aria-hidden="true">
          {ticks.map((t) => (
            <g key={t}>
              <line className="analytics-grid" x1={AXIS_LEFT} x2={AXIS_LEFT + plotW} y1={y(t)} y2={y(t)} />
              <text className="analytics-axis" x={AXIS_LEFT - 6} y={y(t)} dy="0.32em" textAnchor="end">{compact(t)}</text>
            </g>
          ))}
          {stack.days.map((d, i) => {
            const values = stack.series.map((_, j) => stack.values[i]?.[j] ?? 0);
            const starts = stackStarts(values);
            return (
              <g key={d}>
                {stack.series.map((s, j) => {
                  const v = values[j] ?? 0;
                  if (v <= 0) return null;
                  const y0 = y(starts[j] ?? 0);
                  const y1 = y((starts[j] ?? 0) + v);
                  return <rect key={s.key} x={center(i) - barW / 2} width={barW} y={y1} height={Math.max(0.5, y0 - y1)} fill={slotColor(s.slot)} />;
                })}
                {(i % every === (count - 1) % every) ? (
                  <text className="analytics-axis" x={center(i)} y={height - 5} textAnchor="middle">{shortDay(d)}</text>
                ) : null}
              </g>
            );
          })}
          {selected !== null ? <line className="analytics-rule" x1={center(selected)} x2={center(selected)} y1={TOP} y2={TOP + plotH} /> : null}
        </svg>
        {day !== null ? (
          <div className="analytics-tooltip" role="status" style={{ left: tipLeft }}>
            <strong>{shortDay(day)} · {compact(dayTotal(stack, selected ?? 0))}</strong>
            {rows.map(({ s, v }) => <span key={s.key}>{s.title}: {compact(v)}</span>)}
          </div>
        ) : null}
      </div>
      <Legend series={stack.series} />
    </div>
  );
}

const LABEL_W = 132;
const VALUE_W = 54;

/**
 * Horizontal bars: stacked by the chart's series, or one bar per row in the row's own color.
 * `average` draws Focus Queue's dashed average line.
 */
export function HBars(props: { chart: BarChart; rowHeight: number; average?: number; legend?: boolean; label: string }) {
  const { chart, rowHeight } = props;
  const [ref, width] = useWidth();
  const valueW = chart.rows.some((r) => r.valueLabel !== undefined) ? VALUE_W : 8;
  const plotW = Math.max(40, width - LABEL_W - valueW);
  const plotH = chart.rows.length * rowHeight;
  const height = TOP + plotH + AXIS_BOTTOM;
  const max = Math.max(props.average ?? 0, ...chart.rows.map((r) => r.segments.reduce((s, v) => s + v, 0)));
  const ticks = axisTicks(max, 4);
  const top = ticks[ticks.length - 1] ?? 1;
  const x = (v: number): number => LABEL_W + (v / Math.max(1, top)) * plotW;
  const barH = Math.min(rowHeight - 8, 20);
  const color = (slot: Slot | undefined, j: number): string => slotColor(slot ?? chart.series[j]?.slot ?? 0);
  return (
    <div className="analytics-chart">
      <div ref={ref} className="analytics-plot">
        <svg width={width} height={height} role="img" aria-label={props.label}>
          {ticks.map((t) => (
            <g key={t}>
              <line className="analytics-grid" x1={x(t)} x2={x(t)} y1={TOP} y2={TOP + plotH} />
              <text className="analytics-axis" x={x(t)} y={height - 5} textAnchor="middle">{compact(t)}</text>
            </g>
          ))}
          {chart.rows.map((row, i) => {
            const cy = TOP + rowHeight * (i + 0.5);
            const starts = stackStarts(row.segments);
            const total = row.segments.reduce((s, v) => s + v, 0);
            return (
              <g key={row.key}>
                <title>{`${row.title ?? row.label}: ${compact(total)}`}</title>
                {row.label !== "" ? <text className="analytics-row-label" x={LABEL_W - 8} y={cy} dy="0.32em" textAnchor="end">{truncate(row.label, 20)}</text> : null}
                {row.segments.map((v, j) => {
                  if (v <= 0) return null;
                  const x0 = x(starts[j] ?? 0);
                  return <rect key={j} x={x0} y={cy - barH / 2} width={Math.max(1, x((starts[j] ?? 0) + v) - x0)} height={barH} rx={2} fill={color(row.slot, j)} />;
                })}
                {row.valueLabel !== undefined ? <text className="analytics-axis" x={x(total) + 5} y={cy} dy="0.32em">{row.valueLabel}</text> : null}
              </g>
            );
          })}
          {props.average !== undefined && props.average > 0 ? (
            <line className="analytics-average" x1={x(props.average)} x2={x(props.average)} y1={TOP} y2={TOP + plotH} />
          ) : null}
        </svg>
      </div>
      {props.legend === false ? null : <Legend series={chart.series} />}
    </div>
  );
}

const truncate = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Focus Queue's component bars: a label, a bar scaled to the largest row, and the value. */
export function ComponentBars(props: { rows: readonly ComponentRow[] }) {
  const max = Math.max(1, ...props.rows.map((r) => r.tokens));
  return (
    <div className="analytics-components">
      {props.rows.map((r) => (
        <div key={r.key} className="analytics-component" title={r.key}>
          <span className="analytics-component-label">{componentLabel(r.label)}</span>
          <span className="analytics-component-track"><span className="analytics-component-bar" style={{ width: `${Math.max(0.5, (r.tokens / max) * 100)}%` }} /></span>
          <span className="analytics-number">{compact(r.tokens)}</span>
        </div>
      ))}
    </div>
  );
}

export function Card(props: { title?: string; subtitle?: string; children: ReactNode; label?: string }) {
  return (
    <section className="analytics-card" aria-label={props.label ?? props.title}>
      {props.title !== undefined ? (
        <div className="analytics-card-title">
          <h2>{props.title}</h2>
          {props.subtitle !== undefined ? <p>{props.subtitle}</p> : null}
        </div>
      ) : null}
      {props.children}
    </section>
  );
}
