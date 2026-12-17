// KAI-091 lane 9: small inline SVG icons for the review panels (no icon packages, no SF
// Symbols). Each strokes currentColor so CSS sets the tone.
import type { ReactNode } from "react";

type IconProps = { size?: number; className?: string };

const svg = (size: number, className: string | undefined, children: ReactNode) => (
  <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {children}
  </svg>
);

export function RefreshIcon({ size = 14, className }: IconProps) {
  return svg(size, className, <>
    <path d="M13 8a5 5 0 11-1.5-3.6" />
    <path d="M13 2.5v2.8h-2.8" />
  </>);
}

/** Two columns: the side-by-side layout. */
export function SplitIcon({ size = 14, className }: IconProps) {
  return svg(size, className, <>
    <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
    <path d="M8 2.5v11" />
  </>);
}

/** Stacked lines: the unified layout. */
export function UnifiedIcon({ size = 14, className }: IconProps) {
  return svg(size, className, <>
    <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
    <path d="M4.5 6h7M4.5 8h5M4.5 10h7" />
  </>);
}

/** A pencil: edit the file (KAI-221). */
export function EditIcon({ size = 14, className }: IconProps) {
  return svg(size, className, <>
    <path d="M10.8 2.7l2.5 2.5L5.6 12.9 2.5 13.5l.6-3.1z" />
    <path d="M9.3 4.2l2.5 2.5" />
  </>);
}

/** Two offset arrows: compare changes. */
export function ChangesIcon({ size = 14, className }: IconProps) {
  return svg(size, className, <>
    <path d="M5 2.5v8M2.8 8.3L5 10.5l2.2-2.2" />
    <path d="M11 13.5v-8M8.8 7.7L11 5.5l2.2 2.2" />
  </>);
}
