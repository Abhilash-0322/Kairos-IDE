// M21 section 6 peer cryptography, Node built-ins only. A host proves its host key (L1's HostKey,
// P-256, private half in the Keychain) by signing short-lived values bound to the gateway origin
// it talks to, so nothing replayable is stored or logged. The six-digit code (a short
// authentication string, SAS) binds both host keys and both nonces of one join, so a host in the
// middle of a join would show a different code on each Mac.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { canonicalJwk, thumbprint, type PublicJwk } from "../crypto.js";

/** The signed bytes for a gateway challenge (the peer twin of remote/crypto.ts signedMessage). */
export function peerTicketMessage(origin: string, hostId: string, challenge: string): string {
  return `kairos-peer-v1\nticket\n${origin}\n${hostId}\n${challenge}`;
}

/** The signed bytes of a join request: proves the joiner holds the key it asks to be approved with. */
export function peerJoinMessage(origin: string, hostId: string, githubUserId: number, nonce: string, keyThumbprint: string): string {
  return `kairos-peer-v1\njoin\n${origin}\n${hostId}\n${githubUserId}\n${nonce}\n${keyThumbprint}`;
}

/** The bytes an approver signs into a `peer_hosts` row, so every member can check who let a host in. */
export function peerApprovalMessage(input: { peer_set_id: string; host_id: string; key_thumbprint: string; github_user_id: number; approved_by: string; approved_at: string }): string {
  return `kairos-peer-v1\napprove\n${input.peer_set_id}\n${input.host_id}\n${input.key_thumbprint}\n${input.github_user_id}\n${input.approved_by}\n${input.approved_at}`;
}

/** ES256 (IEEE P1363 r||s, base64url) over `message`, as L1's HostKey.sign produces. */
export function verifyEs256(jwk: PublicJwk | string, message: string, signature: string): boolean {
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    const key = createPublicKey({ key: (typeof jwk === "string" ? JSON.parse(jwk) : jwk) as PublicJwk, format: "jwk" });
    return verify("sha256", Buffer.from(message, "utf8"), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

/** 16 random bytes, base64url (22 characters): a join nonce. */
export function newNonce(): string {
  return randomBytes(16).toString("base64url");
}

export const NONCE = /^[A-Za-z0-9_-]{22}$/;

/**
 * The six-digit code both Macs show for one join (M21 section 6). Inputs are ordered by role, not
 * sorted, so a swapped pair gives another code: SHA-256 over a domain tag, the joiner's and the
 * member's JWK thumbprints (RFC 7638), and the joiner's and the member's nonces; the first four
 * bytes, big-endian, modulo 1,000,000, zero-padded. Vectors: services/kairosd/test/fixtures/peer-sas-vectors.json.
 */
export function shortAuthString(input: { joiner_key: PublicJwk; member_key: PublicJwk; joiner_nonce: string; member_nonce: string }): string {
  const digest = createHash("sha256")
    .update(`kairos-peer-sas-v1\n${thumbprint(input.joiner_key)}\n${thumbprint(input.member_key)}\n${input.joiner_nonce}\n${input.member_nonce}`, "utf8")
    .digest();
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

export { canonicalJwk, thumbprint };

/** The signed bytes a joining Mac sends when it asks a member how its join went. */
export function peerStatusMessage(origin: string, hostId: string, joinId: string): string {
  return `kairos-peer-v1\njoin_status\n${origin}\n${hostId}\n${joinId}`;
}
