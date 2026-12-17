// Launch-selection contract, transcribed from docs/modules/m6-context-scoped-data.md
// section 6 (D4, mechanism only). Change these only with the M6 document.

import type { Scope } from "../placement/types.js";

/** One scope file as read from disk. `lines` are in file order, without trailing newlines. */
export type ScopeFile = { scope: Scope; target_id: string; path: string; lines: string[] };

export type LaunchInput = { x_tokens: number; h_tokens: number; user: ScopeFile; project: ScopeFile; task: ScopeFile };

export type ScopeSelection = { scope: Scope; count: number; characters: number };

export type LaunchContext = {
  text: string;
  characters: number;
  /** chars/4 rounded half up; always an estimate. */
  estimated_tokens: number;
  cap_tokens: number;
  x_tokens: number;
  selected: ScopeSelection[];
  excluded: ScopeSelection[];
};
