// KAI-110 lane 1: decoding Focus Queue's development.json. The keys and shape are Kairos's own
// (model.ts mirrors Focus Queue field for field); only dates differ. Focus Queue's JSONEncoder
// writes Apple reference-date seconds (since 2001-01-01T00:00:00Z) as doubles; Kairos writes
// ISO 8601 with milliseconds (the KSP Timestamp). Browser-safe.
import { decodeDevelopmentProcess, parseDevelopmentProcess, type DecodeOptions } from "./process.js";
import type { DevelopmentProcess } from "./model.js";

/** Seconds between the Unix epoch and Apple's reference date. */
export const APPLE_REFERENCE_EPOCH_SECONDS = 978_307_200;

/** Apple reference seconds → ISO 8601 UTC, rounded to the millisecond. */
export function appleSecondsToIso(seconds: number): string {
  if (!Number.isFinite(seconds)) throw new RangeError("a Focus Queue date must be a finite number");
  return new Date(Math.round((seconds + APPLE_REFERENCE_EPOCH_SECONDS) * 1000)).toISOString();
}

/** ISO 8601 → Apple reference seconds (millisecond precision). */
export function isoToAppleSeconds(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new RangeError(`${iso} is not an ISO 8601 date`);
  return ms / 1000 - APPLE_REFERENCE_EPOCH_SECONDS;
}

/** Decodes a parsed Focus Queue development.json (numeric dates). ISO dates are accepted too. */
export function decodeFocusQueueProcess(raw: unknown, options: Omit<DecodeOptions, "numericDate"> = {}): DevelopmentProcess {
  return decodeDevelopmentProcess(raw, { ...options, numericDate: appleSecondsToIso });
}

/** Parses Focus Queue development.json text. */
export function parseFocusQueueProcess(text: string, options: Omit<DecodeOptions, "numericDate"> = {}): DevelopmentProcess {
  return parseDevelopmentProcess(text, { ...options, numericDate: appleSecondsToIso });
}

/** Every date field of a process, by JSON path; the importer's round-trip check walks these. */
export function processDatePaths(process: DevelopmentProcess): string[] {
  const paths = ["updatedAt"];
  for (const id of Object.keys(process.steps)) paths.push(`steps.${id}.updatedAt`);
  for (const key of Object.keys(process.links)) paths.push(`links.${key}.updatedAt`);
  if (process.steward) paths.push("steward.ranAt");
  for (const role of Object.keys(process.contracts)) paths.push(`contracts.${role}.signedAt`);
  return paths;
}

/** Counts that a staging import reports and a round-trip test compares. */
export function processCounts(process: DevelopmentProcess): { links: number; dependencies: number; modules: number; steps: number; contracts: number } {
  return {
    links: Object.keys(process.links).length,
    dependencies: Object.keys(process.dependencies).length,
    modules: process.modules.length,
    steps: Object.keys(process.steps).length,
    contracts: Object.keys(process.contracts).length,
  };
}
