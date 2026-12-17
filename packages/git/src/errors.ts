// M9 section 7's error codes. M4 owns the wire framing; these names are the KSP codes, so
// kairosd maps a GitError to a KSP error without a table.

export const GIT_CODES = {
  E_WORKSPACE_CONFLICT: false,
  E_WORKSPACE_UNAVAILABLE: false,
  E_PATH_OCCUPIED: false,
  E_BRANCH_EXISTS: false,
  E_GIT_LOCKED: true,
  E_GIT_FAILED: false,
  E_GIT_UNSUPPORTED: false,
  E_REPO_UNSUPPORTED: false,
  E_OWNERSHIP: false,
  E_INVALID_ARGUMENT: false,
  // Section 7.6, remote Git and the GitHub CLI (KAI-088 lane C).
  E_REF_PROTECTED: false,
  E_PUSH_REJECTED: false,
  E_LEASE_MISMATCH: false,
  E_NOT_INTEGRATED: false,
  E_REMOTE_DELETE_OFF: false,
  E_GH_MISSING: false,
  E_GH_AUTH: false,
  E_GH_FAILED: false,
} as const;
export type GitCode = keyof typeof GIT_CODES;

export class GitError extends Error {
  readonly code: GitCode;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: GitCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "GitError";
    this.code = code;
    this.retryable = GIT_CODES[code];
    this.details = details;
  }
}

export const isGitError = (value: unknown): value is GitError => value instanceof GitError;

/** Section 4.1 rule 5: at most 2 KiB of stderr survives, after redaction. */
export const STDERR_KEEP_BYTES = 2048;

/**
 * Section 4.1 rule 5: credentials in remote URLs never reach a log or `recovery_payload`.
 * `scheme://user:secret@host` keeps the scheme and host; `user@host` SSH forms carry no secret.
 */
export function redactStderr(stderr: string): string {
  const redacted = stderr.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@");
  const bytes = Buffer.from(redacted, "utf8");
  return bytes.length <= STDERR_KEEP_BYTES ? redacted : `${bytes.subarray(0, STDERR_KEEP_BYTES).toString("utf8")}…`;
}
