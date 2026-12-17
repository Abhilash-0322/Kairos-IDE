// M8 section 3.1 identifiers. Every ID is a lowercase canonical UUIDv7 minted by kairosd.
// Handlers mint through tx.newId(), which is @kairos/storage's RFC 9562 generator, so the
// whole service has one generator. This file holds the shape checks and the task-key rule.
import { randomBytes } from "node:crypto";

/** Version 7, variant 10, lowercase. */
export const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const isId = (value: unknown): value is string => typeof value === "string" && UUID_V7_PATTERN.test(value);

/** Section 3.1 rule 1: a task with no key gets `task-` plus 12 random lowercase hex digits. */
export const mintTaskKey = (): string => `task-${randomBytes(6).toString("hex")}`;

/** Keys are labels a person reads and M6 names a folder after, so they stay path-safe. */
export const TASK_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** An absolute path of any OS: /x, a drive path, or a network share. No node:path here, so a row reads the same on every machine. */
export const isAbsolutePath = (path: string): boolean => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path);
