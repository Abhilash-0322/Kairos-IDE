// Compile-time check, read only by the root typecheck (tsconfig.typecheck.json
// includes apps/*/src; this package's own tsconfig excludes this file because
// it reaches outside rootDir). It fails the typecheck when the PWA's bridge
// stops being usable wherever the desktop renderer expects its KairosBridge,
// or the reverse. It emits nothing and nothing imports it.
import type { KairosBridge as DesktopBridge, LoadMessage as DesktopLoadMessage, TerminalPort as DesktopPort } from "../../desktop/src/renderer/bridge.js";
import type { KairosBridge, LoadMessage, TerminalPort } from "./bridge-types.js";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const bridgeFits: Same<KairosBridge, DesktopBridge> = true;
const loadFits: Same<LoadMessage, DesktopLoadMessage> = true;
const portFits: Same<TerminalPort, DesktopPort> = true;
export const DESKTOP_FIT = [bridgeFits, loadFits, portFits] as const;
