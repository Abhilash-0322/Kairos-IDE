// KAI-129: Focus Queue's CapacityPanelView (CapacityView.swift): the compact hardware and budget
// readout above the queue's tabs and at the top of the New Task sheet. Advisory only; it never
// blocks a launch. Shown only while Settings › General › Capacity panel is on.
import { gigabytes, compactTokens, meterTone, READINESS_HEADLINES, type CapacityTrend } from "@kairos/domain/capacity";
import { useSyncExternalStore, type ReactNode } from "react";
import { ScheduledLink } from "../queue/ProjectHeader.js";
import { IconBolt, IconPerson, IconSwap, IconTrendEasing, IconTrendRising, IconTrendSteady } from "../queue/icons.js";
import { useViewPrefs } from "../shell/view-prefs.js";
import { capacityFeedFor, currentTip, type CapacityState } from "./model.js";

const TREND: Record<CapacityTrend, { icon: () => ReactNode; text: string }> = {
  rising: { icon: IconTrendRising, text: "Load rising" },
  steady: { icon: IconTrendSteady, text: "Steady" },
  easing: { icon: IconTrendEasing, text: "Easing" },
};

function Meter(props: { label: string; fraction: number; detail: string }) {
  const width = `${Math.max(3, Math.min(1, props.fraction) * 100)}%`;
  return (
    <div className="capacity-meter">
      <div className="capacity-meter-head">
        <span className="capacity-meter-label">{props.label}</span>
        <span className="capacity-meter-detail">{props.detail}</span>
      </div>
      <div className="capacity-bar" role="meter" aria-label={props.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(props.fraction * 100)}>
        <div className={`capacity-bar-fill tone-${meterTone(props.fraction)}`} style={{ width }} />
      </div>
    </div>
  );
}

export type CapacityPanelViewProps = { state: CapacityState; scheduledCount?: number; onOpenSchedule?: (() => void) | undefined };

/** The panel for one feed state; split out so tests render it without a feed. */
export function CapacityPanelView(props: CapacityPanelViewProps) {
  const { snapshot, advice, trend } = props.state;
  const tip = currentTip(props.state);
  const Trend = TREND[trend];
  let body: ReactNode;
  if (snapshot !== null && advice !== null) {
    body = (
      <>
        <div className="capacity-head">
          <span className={`capacity-dot readiness-${advice.readiness}`} aria-hidden="true" />
          <span className="capacity-headline">{READINESS_HEADLINES[advice.readiness]}</span>
          <ScheduledLink count={props.scheduledCount ?? 0} {...(props.onOpenSchedule === undefined ? {} : { onOpen: props.onOpenSchedule })} />
          <span className="spacer" />
          <span className="capacity-trend"><Trend.icon />{Trend.text}</span>
        </div>
        <div className="capacity-meters">
          <Meter label="CPU" fraction={snapshot.cpuUsedFraction} detail={`${Math.round(snapshot.cpuUsedFraction * 100)}% · ${snapshot.cpuCoreCount} cores`} />
          <Meter label="Memory" fraction={snapshot.memoryUsedFraction} detail={`${gigabytes(snapshot.memoryUsedBytes)}/${gigabytes(snapshot.memoryTotalBytes)} GB`} />
        </div>
        {snapshot.tokensLast5Hours > 0 || snapshot.liveAgentCount > 0 || snapshot.swapUsedBytes > 0 ? (
          <div className="capacity-facts">
            {snapshot.tokensLast5Hours > 0 ? <span><IconBolt />~{compactTokens(snapshot.tokensLast5Hours)} tokens · 5h</span> : null}
            {snapshot.liveAgentCount > 0 ? <span><IconPerson />{snapshot.liveAgentCount} live</span> : null}
            {snapshot.swapUsedBytes > 0 ? <span><IconSwap />swap {gigabytes(snapshot.swapUsedBytes)} GB</span> : null}
          </div>
        ) : null}
        {tip !== null ? <p className="capacity-tip" key={tip}>{tip}</p> : null}
      </>
    );
  } else if (props.state.note !== null) {
    body = <p className="capacity-note">{props.state.note}</p>;
  } else {
    body = <div className="capacity-loading"><span className="capacity-spinner" aria-hidden="true" />Reading machine load…</div>;
  }
  return <section className="capacity-panel" aria-label="Machine capacity estimate">{body}</section>;
}

/** The live panel: subscribes to the bridge's shared feed while mounted. */
export function CapacityPanel(props: { bridge: Parameters<typeof capacityFeedFor>[0]; scheduledCount?: number; onOpenSchedule?: (() => void) | undefined }) {
  const feed = capacityFeedFor(props.bridge);
  const state = useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot);
  return <CapacityPanelView state={state} {...(props.scheduledCount === undefined ? {} : { scheduledCount: props.scheduledCount })} onOpenSchedule={props.onOpenSchedule} />;
}

/** The panel when Settings turns it on, else nothing (and no requests). */
export function OptionalCapacityPanel(props: Parameters<typeof CapacityPanel>[0]) {
  return useViewPrefs().capacityPanel ? <CapacityPanel {...props} /> : null;
}
