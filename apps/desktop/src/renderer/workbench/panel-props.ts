// Props every workbench panel component receives from WorkbenchHost. Kept
// outside workbench-host/ so panels never import the Dockview layer (M14).
import type { PanelParams } from "./panels.js";

export type HostPanelProps<P extends PanelParams = PanelParams> = {
  panelId: string;
  params: P;
  /** True while the panel's content is on screen (its tab is shown, and no page covers the workbench). */
  visible: boolean;
  /** True while the panel is the workbench's active panel. */
  active: boolean;
};
