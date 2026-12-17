// KAI-091 Lane 5: small inline SVG icons drawn for the file panels (no icon
// packages, no SF Symbols). Each takes currentColor so CSS sets the tone.
import type { ReactNode } from "react";

type IconProps = { size?: number; className?: string };

const svg = (size: number, className: string | undefined, children: ReactNode) => (
  <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {children}
  </svg>
);

export function ChevronIcon({ size = 12, className, open = false }: IconProps & { open?: boolean }) {
  return svg(size, className, <path d={open ? "M4 6l4 4 4-4" : "M6 4l4 4-4 4"} />);
}

export function FolderIcon({ size = 14, className, open = false }: IconProps & { open?: boolean }) {
  return svg(size, className, open
    ? <path d="M1.8 4.2v8.1c0 .4.3.7.7.7h9.6l2.2-5.3H4.6L2.5 13M1.8 4.2c0-.4.3-.7.7-.7h3.3l1.4 1.5h5.1c.4 0 .7.3.7.7v1.9" />
    : <path d="M1.8 4.2c0-.4.3-.7.7-.7h3.3l1.4 1.5h6.3c.4 0 .7.3.7.7v6.6c0 .4-.3.7-.7.7H2.5c-.4 0-.7-.3-.7-.7z" />);
}

export function FileIcon({ size = 14, className }: IconProps) {
  return svg(size, className, <>
    <path d="M3.5 1.8h5.6l3.4 3.4v8.3c0 .4-.3.7-.7.7H3.5c-.4 0-.7-.3-.7-.7V2.5c0-.4.3-.7.7-.7z" />
    <path d="M9 1.9v3.4h3.4" />
  </>);
}

export function LinkIcon({ size = 14, className }: IconProps) {
  return svg(size, className, <>
    <path d="M6.6 9.4l2.8-2.8" />
    <path d="M7.4 4.6l1.1-1.1a2.5 2.5 0 013.5 3.5l-1.1 1.1M8.6 11.4l-1.1 1.1A2.5 2.5 0 014 9l1.1-1.1" />
  </>);
}

export function RefreshIcon({ size = 14, className }: IconProps) {
  return svg(size, className, <>
    <path d="M13 8a5 5 0 11-1.5-3.6" />
    <path d="M13 2.5v2.8h-2.8" />
  </>);
}

export function SearchIcon({ size = 12, className }: IconProps) {
  return svg(size, className, <>
    <circle cx="7" cy="7" r="4.2" />
    <path d="M10.2 10.2l3.3 3.3" />
  </>);
}

export function LockIcon({ size = 12, className }: IconProps) {
  return svg(size, className, <>
    <rect x="3.2" y="7" width="9.6" height="6.5" rx="1.2" />
    <path d="M5.4 7V5a2.6 2.6 0 015.2 0v2" />
  </>);
}

export function WarningIcon({ size = 14, className }: IconProps) {
  return svg(size, className, <>
    <path d="M8 2.2l6 10.6H2z" />
    <path d="M8 6.5v3M8 11.3v.1" />
  </>);
}
