// KAI-128 lane 3: one lane of clips and one clip (Focus Queue's `lane`, `clipView`, and
// ScheduleClipView). A clip is as wide as its label, or as its expected run once zoomed in,
// and stops before its row's next fire. The page owns selection, drag, and nudge state; this
// file draws them and reports pointer and key input back.
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import {
  clipAccessibilityHint, clipAccessibilityLabel, clipLines, historyLines, KIND_COLORS, OUTCOME_COLORS, snap, snapMinutes,
  type TimelineClip, type TimeWindow,
} from "@kairos/domain/schedule";
import { ClipCard } from "./ClipDetail.js";
import { KIND_ICONS, IconLock, OUTCOME_ICONS } from "./icons.js";
import { METRICS, naturalWidth, type LaidOutTrack } from "./layout.js";

const HOUR = 3_600_000;

/** A clip's three lines while it sits `offsetPx` from its fire (live and snapped while dragged). */
export function clipText(clip: TimelineClip, offsetPx: number, pxPerMs: number, zone: string): { when: string; run: string; shown: number } {
  const shown = offsetPx === 0 ? clip.start : snap(clip.start + offsetPx / pxPerMs, snapMinutes(pxPerMs * HOUR), zone);
  const lines = clip.outcome !== null ? historyLines(clip, clip.outcome, zone) : clipLines(clip.job, shown, zone);
  return { ...lines, shown };
}

/** Where and how wide a clip draws (FQ clipView): label width, clamped to the slot, widened to the run. */
export function clipGeometry(clip: TimelineClip, text: { when: string; run: string }, pxPerMs: number, windowStart: number): { x: number; width: number; run: number; truncated: boolean } {
  const natural = naturalWidth(clip.job.title, [text.when, text.run]);
  const run = clip.outcome === null ? clip.job.expectedMs * pxPerMs : 0;
  const slot = (clip.end - clip.start) * pxPerMs - 3;
  const width = Math.max(8, Math.min(slot, Math.max(natural, run)));
  return { x: (clip.start - windowStart) * pxPerMs, width, run: Math.min(run, width), truncated: width < natural };
}

export type ClipHandlers = {
  onClick(clip: TimelineClip, element: HTMLElement): void;
  onPointerDown(clip: TimelineClip, e: ReactPointerEvent<HTMLButtonElement>): void;
  onPointerMove(clip: TimelineClip, e: ReactPointerEvent<HTMLButtonElement>): void;
  onPointerUp(clip: TimelineClip, e: ReactPointerEvent<HTMLButtonElement>): void;
  onKeyDown(clip: TimelineClip, e: ReactKeyboardEvent<HTMLButtonElement>): void;
  onHover(clipId: string | null): void;
};

export type ClipState = { selectedId: string | null; detailId: string | null; hoveredId: string | null; offsets: ReadonlyMap<string, number> };

export function Lane(props: { item: LaidOutTrack; window: TimeWindow; pxPerMs: number; width: number; zone: string; state: ClipState; handlers: ClipHandlers; onEmptyClick: () => void }) {
  const { item, state } = props;
  const raised = item.clips.some((c) => c.id === state.hoveredId || state.offsets.has(c.id) || c.id === state.selectedId);
  return (
    <div className={`sch-lane${raised ? " raised" : ""}`} style={{ width: props.width, height: item.height }}
      onClick={(e) => { if (e.target === e.currentTarget) props.onEmptyClick(); }}>
      {item.clips.map((clip) => <Clip key={clip.id} clip={clip} window={props.window} pxPerMs={props.pxPerMs} zone={props.zone} state={state} handlers={props.handlers} />)}
    </div>
  );
}

function Clip(props: { clip: TimelineClip; window: TimeWindow; pxPerMs: number; zone: string; state: ClipState; handlers: ClipHandlers }) {
  const { clip, state, handlers, pxPerMs } = props;
  const job = clip.job;
  const offset = state.offsets.get(clip.id) ?? 0;
  const text = clipText(clip, offset, pxPerMs, props.zone);
  const g = clipGeometry(clip, text, pxPerMs, props.window.start);
  const selected = state.selectedId === clip.id;
  const lifted = offset !== 0;
  const showsCard = ((state.hoveredId === clip.id && g.truncated) || lifted) && state.detailId !== clip.id;
  const past = clip.outcome !== null;
  const Icon = clip.outcome !== null ? OUTCOME_ICONS[clip.outcome] : job.movable || job.kind === "build" ? KIND_ICONS[job.kind] : IconLock;
  const style = {
    left: g.x + offset,
    top: METRICS.lanePadding + (METRICS.rowHeight - METRICS.clipHeight) / 2 + clip.row * METRICS.rowHeight,
    width: g.width,
    height: METRICS.clipHeight,
    "--kind": KIND_COLORS[job.kind],
    "--fill": past ? "45%" : job.movable || job.build?.state === "running" ? "88%" : job.build !== undefined ? "55%" : "70%",
    "--lead": clip.outcome !== null ? OUTCOME_COLORS[clip.outcome] : "rgb(255 255 255 / 0.85)",
  } as CSSProperties;
  return (
    <div className={`sch-clip-wrap${selected || showsCard ? " raised" : ""}`} style={style}>
      <button
        type="button"
        className={`sch-clip kind-${job.kind}${past ? " past" : ""}${job.movable ? " movable" : ""}${selected ? " selected" : ""}${lifted ? " lifted" : ""}`}
        data-clip-id={clip.id}
        aria-label={clipAccessibilityLabel(clip, text)}
        aria-description={clipAccessibilityHint(job)}
        aria-pressed={selected}
        onClick={(e) => handlers.onClick(clip, e.currentTarget)}
        onPointerDown={(e) => handlers.onPointerDown(clip, e)}
        onPointerMove={(e) => handlers.onPointerMove(clip, e)}
        onPointerUp={(e) => handlers.onPointerUp(clip, e)}
        onPointerCancel={(e) => handlers.onPointerUp(clip, e)}
        onKeyDown={(e) => handlers.onKeyDown(clip, e)}
        onMouseEnter={() => handlers.onHover(clip.id)}
        onMouseLeave={() => handlers.onHover(null)}
      >
        {g.run > 12 ? <span className="sch-clip-run" style={{ width: g.run }} /> : null}
        <span className="sch-clip-lead" />
        <span className="sch-clip-title">{job.title}</span>
        <span className="sch-clip-line"><span className="sch-clip-icon" style={clip.outcome !== null ? { color: OUTCOME_COLORS[clip.outcome] } : undefined}><Icon size={8} /></span>{text.when}</span>
        <span className="sch-clip-line sch-clip-run-text">{text.run}</span>
      </button>
      {showsCard ? <ClipCard job={job} outcome={clip.outcome} when={text.when} run={text.run} /> : null}
    </div>
  );
}
