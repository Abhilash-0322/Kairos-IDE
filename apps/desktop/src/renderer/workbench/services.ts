// What workbench panels need from the app, provided once above the host so
// Dockview's portals inherit it through React context.
import { createContext, useContext } from "react";
import type { ListModel } from "../load.js";
import type { TerminalViewHandle } from "../TerminalView.js";
import type { WorkbenchController } from "./controller.js";

export type WorkbenchServices = {
  model: ListModel;
  controller: WorkbenchController;
  /** Registers an agent panel's terminal so the rail can restore focus to it. */
  onTerminalHandle: (agentId: string, handle: TerminalViewHandle | null) => void;
};

export const WorkbenchServicesContext = createContext<WorkbenchServices | null>(null);

export function useWorkbenchServices(): WorkbenchServices {
  const services = useContext(WorkbenchServicesContext);
  if (services === null) throw new Error("workbench services are not provided");
  return services;
}
