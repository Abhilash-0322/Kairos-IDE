// KSP refusals and small helpers shared by the demo daemon's parts.

export class Refusal extends Error {
  constructor(code, message, details, retryable = false) {
    super(message);
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}

export const refuse = (code, message, details) => {
  throw new Refusal(code, message, details);
};
export const invalid = (message, details) => refuse("E_INVALID_ARGUMENT", message, details);

export async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
