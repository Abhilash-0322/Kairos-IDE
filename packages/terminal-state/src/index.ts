// @kairos/terminal-state: M3's TerminalStateAdapter and the client binding.
// The public types name no @xterm/* type (M3-C22).
export const packageName = "@kairos/terminal-state";

export * from "./types.js";
export { createHeadlessAdapter, LIMITS, ENGINE, ADAPTER_VERSION } from "./headless-adapter.js";
export type { HeadlessAdapterOptions } from "./headless-adapter.js";
export { createClientBinding } from "./client-binding.js";
export { RESTORE_ITEMS } from "./snapshot.js";
export type { RestoreItem } from "./snapshot.js";
export { DECLARED_CAPABILITIES, TERM } from "./capabilities.js";
export type { Capability, Tier } from "./capabilities.js";
export { createWorkerPoolAdapter, defaultWorkerCount } from "./worker-pool.js";
export type { WorkerPoolAdapter, WorkerPoolOptions } from "./worker-pool.js";
