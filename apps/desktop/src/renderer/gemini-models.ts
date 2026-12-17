// KAI-218: Gemini CLI 0.73.0 model ids, read 2026-12-14 from its bundle (packages/core/src/config/models.ts:
// the auto/pro/flash/flash-lite aliases that resolveModel maps, and VALID_GEMINI_MODELS). Only ids that
// CLI accepts for -m; Auto (Gemini CLI routes each request between Pro and Flash) is the start.
// Gemini CLI has no effort flag, so no model offers efforts. Access to preview models follows the
// account or API key; the CLI falls back to a GA model when a preview is not available.
export const GEMINI_MODEL_CHOICES: readonly { label: string; model: string; efforts: readonly string[] }[] = [
  { label: "Auto", model: "auto", efforts: [] },
  { label: "Pro (latest)", model: "pro", efforts: [] },
  { label: "Flash (latest)", model: "flash", efforts: [] },
  { label: "Flash Lite (latest)", model: "flash-lite", efforts: [] },
  { label: "Gemini 3.1 Pro Preview", model: "gemini-3.1-pro-preview", efforts: [] },
  { label: "Gemini 3 Pro Preview", model: "gemini-3-pro-preview", efforts: [] },
  { label: "Gemini 2.5 Pro", model: "gemini-2.5-pro", efforts: [] },
  { label: "Gemini 3.8 Flash", model: "gemini-3.8-flash", efforts: [] },
  { label: "Gemini 3.5 Flash", model: "gemini-3.5-flash", efforts: [] },
  { label: "Gemini 3 Flash Preview", model: "gemini-3-flash-preview", efforts: [] },
  { label: "Gemini 3.5 Flash Lite", model: "gemini-3.5-flash-lite", efforts: [] },
  { label: "Gemini 3.1 Flash Lite", model: "gemini-3.1-flash-lite", efforts: [] },
];
