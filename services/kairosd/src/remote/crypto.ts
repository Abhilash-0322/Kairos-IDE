// M12 pairing and device-key cryptography (KAI-094 strategy sections 2 and 6.4), Node built-ins
// only. The phone keeps a non-extractable P-256 key; kairosd stores its public JWK and checks a
// WebCrypto signature over a short-lived challenge on every connection, so nothing replayable is
// ever stored or logged.
import { createHash, createPublicKey, randomBytes, randomInt, timingSafeEqual, verify } from "node:crypto";

/** Crockford base32 (no I, L, O, U): codes read aloud or typed from a screen survive confusion. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A 40-bit code, `XXXX-XXXX` (strategy section 6.3 `device.pair_begin`). */
export function newPairingCode(): string {
  let out = "";
  for (let i = 0; i < 8; i += 1) out += CROCKFORD[randomInt(32)];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** Uppercase, drop separators, and read O as 0 and I or L as 1 (Crockford decoding); null when it cannot be a code. */
export function normalizeCode(input: string): string | null {
  const plain = input.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(plain) ? plain : null;
}

/** SHA-256 hex of the normalized code: the only form of a code that kairos.db holds. */
export function codeHash(normalized: string): string {
  return createHash("sha256").update(`kairos-pairing-v1:${normalized}`, "utf8").digest("hex");
}

/** 32 random bytes, base64url: challenges and tickets (strategy section 6.4). */
export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

export type PublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string };

const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;

/** A P-256 public JWK with exactly the members RFC 7638 hashes; anything else (a private `d`, another curve) is refused. */
export function publicJwk(value: unknown): PublicJwk | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const jwk = value as Record<string, unknown>;
  if ("d" in jwk) return null;
  if (jwk["kty"] !== "EC" || jwk["crv"] !== "P-256" || typeof jwk["x"] !== "string" || typeof jwk["y"] !== "string") return null;
  if (!B64URL_32.test(jwk["x"]) || !B64URL_32.test(jwk["y"])) return null;
  const key: PublicJwk = { kty: "EC", crv: "P-256", x: jwk["x"], y: jwk["y"] };
  try {
    createPublicKey({ key, format: "jwk" }); // Rejects a point that is not on the curve.
  } catch {
    return null;
  }
  return key;
}

/** RFC 8785 for this fixed shape: members in code-unit order, no whitespace. */
export function canonicalJwk(key: PublicJwk): string {
  return `{"crv":"${key.crv}","kty":"${key.kty}","x":"${key.x}","y":"${key.y}"}`;
}

/** RFC 7638 thumbprint: SHA-256 of the required members in order, base64url. */
export function thumbprint(key: PublicJwk): string {
  return createHash("sha256").update(canonicalJwk(key), "utf8").digest("base64url");
}

/** The signed bytes (strategy section 6.4): binds the signature to this gateway's origin and the device. */
export function signedMessage(origin: string, deviceId: string, challenge: string): Buffer {
  return Buffer.from(`kairos-remote-v1\n${origin}\n${deviceId}\n${challenge}`, "utf8");
}

/** ECDSA P-256 SHA-256 over `signedMessage`, IEEE P1363 (`r‖s`, 64 bytes, base64url): WebCrypto's format. */
export function verifySignature(jwkText: string, origin: string, deviceId: string, challenge: string, signature: string): boolean {
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    const key = createPublicKey({ key: JSON.parse(jwkText) as PublicJwk, format: "jwk" });
    return verify("sha256", signedMessage(origin, deviceId, challenge), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

/** Constant-time string equality for tickets and challenges. */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A UUID-shaped value derived from the install ID, so `environment_id` is stable per install yet reveals nothing of it. */
export function environmentIdFor(installId: string): string {
  const hex = createHash("sha256").update(`kairos-remote-environment:${installId}`, "utf8").digest("hex");
  // Version 8 (custom) and the RFC 9562 variant bits, so it is a canonical lowercase UUID.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}
