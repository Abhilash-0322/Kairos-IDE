// The device key and its one use (strategy 2 decision 5, 6.4 "Signature").
// The private key is generated non-extractable, so neither script on the page
// nor a backup of IndexedDB can copy it out; only its public JWK leaves the
// browser, once, at pairing. Every connection then signs a fresh 60-second
// server challenge, and the gateway trades a good signature for a 30-second
// single-use WebSocket ticket. Nothing replayable is ever stored.
//
// Uses only WebCrypto, so the same code runs in the phone's browser and in
// Node's node --test (globalThis.crypto.subtle).

export const SIGNING_DOMAIN = "kairos-remote-v1";

const utf8 = new TextEncoder();

/** RFC 4648 section 5 base64url without padding, the encoding every 6.4 value uses. */
export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
  const padded = text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * The exact bytes the device signs: `"kairos-remote-v1\n" + origin + "\n" +
 * device_id + "\n" + challenge`, UTF-8. Binding the origin means a signature
 * made for one Mac's gateway is useless at another; binding device_id means a
 * challenge issued to one device cannot be answered by another's key.
 */
export function signingInput(origin: string, deviceId: string, challenge: string): Uint8Array<ArrayBuffer> {
  for (const [name, value] of [["origin", origin], ["device_id", deviceId], ["challenge", challenge]] as const) {
    // A newline inside a field would let two different triples sign the same bytes.
    if (value.length === 0 || value.includes("\n")) throw new Error(`invalid ${name} for the signing input`);
  }
  return utf8.encode(`${SIGNING_DOMAIN}\n${origin}\n${deviceId}\n${challenge}`);
}

const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;

/** A new device key pair whose private half can never be exported. */
export async function generateDeviceKey(): Promise<CryptoKeyPair> {
  const pair = await crypto.subtle.generateKey(ALGORITHM, false, ["sign", "verify"]);
  return pair as CryptoKeyPair;
}

/**
 * The public JWK the gateway stores (strategy 6.2 `public_key_jwk`). Only
 * the members RFC 7638 thumbprints use, so the gateway's JCS form and
 * thumbprint do not depend on browser extras such as `key_ops` or `ext`.
 */
export async function exportPublicJwk(pair: CryptoKeyPair): Promise<{ kty: "EC"; crv: "P-256"; x: string; y: string }> {
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") throw new Error("unexpected public key shape");
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}

/**
 * Signs a challenge: ECDSA P-256 with SHA-256. WebCrypto already returns the
 * IEEE P1363 form (r and s, 32 bytes each) the gateway expects, so no DER
 * conversion happens here.
 */
export async function signChallenge(privateKey: CryptoKey, origin: string, deviceId: string, challenge: string): Promise<string> {
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, signingInput(origin, deviceId, challenge));
  const bytes = new Uint8Array(signature);
  if (bytes.length !== 64) throw new Error(`expected a 64-byte P1363 signature, got ${bytes.length}`);
  return base64url(bytes);
}

/** The verifier side, for the mock gateway and the vector tests. */
export async function verifyChallenge(publicJwk: JsonWebKey, origin: string, deviceId: string, challenge: string, signature: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("jwk", publicJwk, ALGORITHM, false, ["verify"]);
  const bytes = fromBase64url(signature);
  if (bytes.length !== 64) return false;
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, bytes, signingInput(origin, deviceId, challenge));
}
