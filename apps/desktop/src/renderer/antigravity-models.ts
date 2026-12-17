// KAI-218: Antigravity CLI 1.5.30 models and efforts, from `agy models` on the maintainer's signed-in account
// (2026-12-15). `agy models` lists one entry per effort ("gemini-4-neon-high"); `--model gemini-4-neon
// --effort high` selects it. The documented Gemini 4 Argon and Gemini 3.8 Flash are left out: that
// account is not offered them, and agy then refuses the choice in print mode and runs its own default
// in the TUI. The Orchestrator models take no effort.
const FULL = ["low", "medium", "high", "xhigh"] as const;
const THREE = ["low", "medium", "high"] as const;
export const ANTIGRAVITY_MODEL_CHOICES: readonly { label: string; model: string; efforts: readonly string[] }[] = [
  { label: "Gemini 4 Neon", model: "gemini-4-neon", efforts: FULL },
  { label: "Gemini 4 Carbon", model: "gemini-4-carbon", efforts: THREE },
  { label: "Gemini 4 Hydrogen", model: "gemini-4-hydrogen", efforts: FULL },
  { label: "Orchestrator (Neon)", model: "gemini-pro-orchestrator-neon", efforts: [] },
  { label: "Orchestrator (Carbon)", model: "gemini-pro-orchestrator", efforts: [] },
  { label: "Orchestrator (Argon)", model: "gemini-pro-orchestrator-argon", efforts: [] },
  { label: "Claude Opus 5.5", model: "claude-opus-5-5", efforts: THREE },
  { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5", efforts: THREE },
];
