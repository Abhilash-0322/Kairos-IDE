// KAI-087 stub: the bottom status bar, a thin chrome strip in the HIG
// pattern. Left slot carries the coordinator state, right slot the work mode.
// KAI-173: the middle carries the provider usage-limit meters; without it a
// spacer keeps the two ends apart.
import type { ReactNode } from "react";

export function StatusBar(props: { left?: ReactNode; center?: ReactNode; right?: ReactNode }) {
  return (
    <>
      <span className="status-left">{props.left}</span>
      {props.center ?? <span className="spacer" />}
      <span className="status-right">{props.right}</span>
    </>
  );
}
