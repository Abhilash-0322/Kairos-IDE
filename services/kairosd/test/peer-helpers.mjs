// KAI-193 lane L2 test fixtures: a fake host key shaped like L1's HostKey (P-256, ES256 IEEE
// P1363 base64url signatures, RFC 7638 thumbprint), never a Keychain key.
import { createHash, generateKeyPairSync, sign } from "node:crypto";

export function fakeHostKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { kty, crv, x, y } = publicKey.export({ format: "jwk" });
  const jwk = { kty, crv, x, y };
  return {
    sign: (data) => sign("sha256", typeof data === "string" ? Buffer.from(data, "utf8") : data, { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url"),
    publicJwk: () => jwk,
    thumbprint: () => createHash("sha256").update(`{"crv":"${crv}","kty":"${kty}","x":"${x}","y":"${y}"}`).digest("base64url"),
  };
}

/** A host identity with a key that can be replaced (rejoining after a revocation). */
export function fakeIdentity(hostId) {
  let key = fakeHostKey();
  return { hostId: () => hostId, key: () => key, rotateKey: async () => (key = fakeHostKey()) };
}

/**
 * The identity daemon.ts builds from L1's engine, over L1's real host-key code (loadHostKey,
 * rotateHostKey) with its in-memory key store instead of the Keychain.
 */
export async function engineBackedIdentity(hostId) {
  const { loadHostKey, rotateHostKey, memoryKeyStore } = await import("../dist/sync/host-key.js");
  const store = memoryKeyStore();
  let key = await loadHostKey(hostId, store);
  return { store, hostId: () => hostId, key: () => key, rotateKey: async () => (key = await rotateHostKey(hostId, store)) };
}
