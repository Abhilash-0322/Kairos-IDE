// Strategy 6.4 "Signature": ECDSA P-256 / SHA-256, IEEE P1363 (64 bytes,
// base64url), over "kairos-remote-v1\n" + origin + "\n" + device_id + "\n" +
// challenge. These pin the exact bytes and the key's non-extractability.
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { test } from "node:test";
import { base64url, exportPublicJwk, fromBase64url, generateDeviceKey, signChallenge, signingInput, verifyChallenge } from "../dist-node/signing.js";

const ORIGIN = "https://mac.example-tailnet.ts.net:8443";
const DEVICE = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196";
const CHALLENGE = "q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJq8M";

test("the signing input is the domain line, origin, device_id, and challenge joined by LF, in UTF-8", () => {
  const bytes = signingInput(ORIGIN, DEVICE, CHALLENGE);
  assert.equal(new TextDecoder().decode(bytes), `kairos-remote-v1\n${ORIGIN}\n${DEVICE}\n${CHALLENGE}`);
  assert.equal(bytes.length, "kairos-remote-v1".length + 1 + ORIGIN.length + 1 + DEVICE.length + 1 + CHALLENGE.length);
  assert.equal(bytes.at(-1), CHALLENGE.charCodeAt(CHALLENGE.length - 1), "no trailing newline");
});

test("a field holding a newline or nothing is refused, so two triples never sign the same bytes", () => {
  assert.throws(() => signingInput(`${ORIGIN}\nx`, DEVICE, CHALLENGE), /origin/);
  assert.throws(() => signingInput(ORIGIN, "", CHALLENGE), /device_id/);
  assert.throws(() => signingInput(ORIGIN, DEVICE, "a\nb"), /challenge/);
});

test("base64url round-trips without padding and rejects other alphabets", () => {
  for (const n of [0, 1, 2, 3, 31, 32, 64]) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff);
    const text = base64url(bytes);
    assert.doesNotMatch(text, /[=+/]/);
    assert.deepEqual(fromBase64url(text), bytes);
  }
  assert.throws(() => fromBase64url("ab+c"), /base64url/);
});

test("the device key is non-extractable and only its public JWK leaves", async () => {
  const pair = await generateDeviceKey();
  assert.equal(pair.privateKey.extractable, false);
  await assert.rejects(crypto.subtle.exportKey("jwk", pair.privateKey));
  const jwk = await exportPublicJwk(pair);
  assert.deepEqual(Object.keys(jwk).sort(), ["crv", "kty", "x", "y"]);
  assert.equal(jwk.kty, "EC");
  assert.equal(jwk.crv, "P-256");
  assert.equal(fromBase64url(jwk.x).length, 32);
  assert.equal(fromBase64url(jwk.y).length, 32);
});

test("signatures are 64-byte P1363 and verify with an independent verifier (node:crypto, ieee-p1363)", async () => {
  const pair = await generateDeviceKey();
  const jwk = await exportPublicJwk(pair);
  const signature = await signChallenge(pair.privateKey, ORIGIN, DEVICE, CHALLENGE);
  const raw = fromBase64url(signature);
  assert.equal(raw.length, 64);
  const key = createPublicKey({ key: jwk, format: "jwk" });
  const message = Buffer.from(`kairos-remote-v1\n${ORIGIN}\n${DEVICE}\n${CHALLENGE}`, "utf8");
  assert.equal(verify("sha256", message, { key, dsaEncoding: "ieee-p1363" }, raw), true);
  assert.equal(await verifyChallenge(jwk, ORIGIN, DEVICE, CHALLENGE, signature), true);
});

test("a signature does not transfer to another origin, device, or challenge", async () => {
  const pair = await generateDeviceKey();
  const jwk = await exportPublicJwk(pair);
  const signature = await signChallenge(pair.privateKey, ORIGIN, DEVICE, CHALLENGE);
  assert.equal(await verifyChallenge(jwk, "https://other.example-tailnet.ts.net:8443", DEVICE, CHALLENGE, signature), false);
  assert.equal(await verifyChallenge(jwk, ORIGIN, "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708197", CHALLENGE, signature), false);
  assert.equal(await verifyChallenge(jwk, ORIGIN, DEVICE, `${CHALLENGE}A`, signature), false);
});
