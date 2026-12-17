// The browser-safe KSP codec and client (KAI-078) that bridge/tauri.ts runs
// on. Assigning the module to KspWeb makes the compiler check that the real
// package still fits the adapter.
import * as browser from "@kairos/ksp/browser";
import type { KspWeb } from "./tauri.js";

export const kspWeb: KspWeb = browser;
