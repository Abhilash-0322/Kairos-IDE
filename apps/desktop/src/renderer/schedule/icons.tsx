// KAI-128 lane 3: the Schedule page's small inline icons, standing in for Focus Queue's SF
// Symbols (timer, repeat, calendar.badge.clock, the outcome circles, lock.fill, and the
// header's calendar.day.timeline.left), drawn as taskmap/parts.tsx draws its own.
import type { ReactNode } from "react";
import type { TimelineJobKind, TimelineOutcome } from "@kairos/domain/schedule";

function Icon(props: { children: ReactNode; size?: number; filled?: boolean }) {
  const size = props.size ?? 14;
  return (
    <svg className="fq-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {props.children}
    </svg>
  );
}

type Sized = { size?: number };

export const IconSchedule = (p: Sized) => <Icon size={p.size ?? 16}><rect x="1.5" y="2.5" width="13" height="11" rx="2" /><path d="M1.5 5.5h13M4 8h4M6 10.5h5" /></Icon>;
export const IconTimer = (p: Sized) => <Icon size={p.size ?? 10}><circle cx="8" cy="9" r="5.5" /><path d="M8 9V6M6.5 1.5h3" /></Icon>;
export const IconRepeat = (p: Sized) => <Icon size={p.size ?? 10}><path d="M2.5 7V6a2 2 0 0 1 2-2h9l-2-2M13.5 9v1a2 2 0 0 1-2 2h-9l2 2" /></Icon>;
export const IconCron = (p: Sized) => <Icon size={p.size ?? 10}><rect x="1.5" y="2.5" width="10" height="10" rx="1.5" /><path d="M1.5 5.5h10M4.5 1v3M8.5 1v3" /><circle cx="12" cy="12" r="3" fill="var(--sch-icon-fill, transparent)" /><path d="M12 10.8V12l.8.6" /></Icon>;
export const IconBuild = (p: Sized) => <Icon size={p.size ?? 10}><path d="M9.5 6.5L3 13l-1-1 6.5-6.5M7 3.5l2-1.5 5 5-1.5 1.5-2-1-2-2z" /></Icon>;
export const IconLock = (p: Sized) => <Icon size={p.size ?? 10}><rect x="3" y="7" width="10" height="7" rx="1.5" fill="currentColor" /><path d="M5 7V5a3 3 0 0 1 6 0v2" /></Icon>;
export const IconReload = () => <Icon><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3h-3" /></Icon>;
export const IconClose = () => <Icon><path d="M4 4l8 8M12 4l-8 8" /></Icon>;
export const IconGlobe = () => <Icon size={13}><circle cx="8" cy="8" r="6" /><path d="M2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12" /></Icon>;
export const IconZoomOut = () => <Icon size={11}><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14M5 7h4" /></Icon>;
export const IconZoomIn = () => <Icon size={11}><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14M5 7h4M7 5v4" /></Icon>;

function Circle(props: { children: ReactNode; size?: number }) {
  const size = props.size ?? 10;
  return (
    <svg className="fq-icon" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="7" fill="currentColor" />
      <g fill="none" stroke="var(--sch-on-outcome, #fff)" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">{props.children}</g>
    </svg>
  );
}

export const KIND_ICONS: Readonly<Record<TimelineJobKind, (p: Sized) => ReactNode>> = { timer: IconTimer, interval: IconRepeat, cron: IconCron, build: IconBuild };
export const OUTCOME_ICONS: Readonly<Record<TimelineOutcome, (p: Sized) => ReactNode>> = {
  completed: (p) => <Circle {...p}><path d="M5 8.2l2 2 4-4.4" /></Circle>,
  interrupted: (p) => <Circle {...p}><rect x="5.5" y="5.5" width="5" height="5" rx="0.5" fill="var(--sch-on-outcome, #fff)" stroke="none" /></Circle>,
  failed: (p) => <Circle {...p}><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" /></Circle>,
  skipped: (p) => <Circle {...p}><path d="M4.5 5.5L7.5 8l-3 2.5M8.5 5.5l3 2.5-3 2.5" /></Circle>,
};
