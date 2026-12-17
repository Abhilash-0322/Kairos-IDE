// Domain refusals. Each code is an M4 section 9 KSP error name (or one M8 proposes to KAI-022),
// so kairosd maps it without translation. A handler throws one before any write, and the storage
// worker rolls the transaction back and keeps the code (M5 section 5.3, S_CONSTRAINT row).
export const DOMAIN_CODES = [
  "E_INVALID_ARGUMENT",
  "E_NOT_FOUND",
  "E_TASK_CLOSED",
  "E_STAGE_EVIDENCE",
  "E_SPAWN_CONFLICT",
  "E_RESUME_NOT_AVAILABLE",
  "E_REVISION_CONFLICT",
  // M20 section 4: attention.set op acknowledge from role hook (M4 section 9).
  "E_ROLE_FORBIDDEN",
] as const;
export type DomainCode = (typeof DOMAIN_CODES)[number];

export class DomainError extends Error {
  readonly code: DomainCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: DomainCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

export const refuse = (code: DomainCode, message: string, details?: Record<string, unknown>): never => {
  throw new DomainError(code, message, details);
};
