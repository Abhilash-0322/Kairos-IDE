// The shared M12 signature vectors (packages/ksp/test/fixtures/remote-signature-vectors.json),
// checked against the gateway's verifier, and a live WebCrypto signature checked the same way, so
// lane C's PWA signer and kairosd agree on bytes and encoding (KAI-094 strategy section 6.4).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { canonicalJwk, publicJwk, signedMessage, thumbprint, verifySignature } from "../dist/remote/crypto.js";
import { webDevice } from "./remote-helpers.mjs";

const file = new URL("../../../packages/ksp/test/fixtures/remote-signature-vectors.json", import.meta.url);
const doc = JSON.parse(readFileSync(file, "utf8"));

test("M12 signature vectors: the message bytes match and each vector verifies exactly when marked valid", () => {
  const jwk = canonicalJwk(publicJwk(doc.public_key_jwk));
  assert.ok(doc.vectors.length >= 4);
  for (const v of doc.vectors) {
    assert.equal(signedMessage(v.origin, v.device_id, v.challenge).toString("utf8"), v.message, v.name);
    assert.equal(Buffer.from(v.message, "utf8").toString("base64url"), v.message_base64url, v.name);
    assert.equal(verifySignature(jwk, v.origin, v.device_id, v.challenge, v.signature), v.valid, v.name);
  }
});

test("M12 signature: a WebCrypto P-256 signature verifies; a signature for another device or challenge does not", async () => {
  const device = await webDevice();
  const jwk = canonicalJwk(publicJwk(device.jwk));
  const origin = doc.vectors[0].origin;
  const id = doc.vectors[0].device_id;
  const sig = await device.sign(origin, id, "challenge-1");
  assert.equal(verifySignature(jwk, origin, id, "challenge-1", sig), true);
  assert.equal(verifySignature(jwk, origin, id, "challenge-2", sig), false);
  assert.equal(verifySignature(jwk, origin, doc.vectors[1].device_id, "challenge-1", sig), false);
});

test("M12 device keys: RFC 7638 thumbprint, and private or foreign keys are refused", () => {
  // RFC 7638 section 3.1 shape on a P-256 key: members crv, kty, x, y in order.
  const key = publicJwk(doc.public_key_jwk);
  assert.equal(canonicalJwk(key), `{"crv":"P-256","kty":"EC","x":"${key.x}","y":"${key.y}"}`);
  assert.match(thumbprint(key), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(publicJwk({ ...doc.public_key_jwk, d: "AAAA" }), null, "a private key is never accepted");
  assert.equal(publicJwk({ ...doc.public_key_jwk, crv: "P-384" }), null);
  assert.equal(publicJwk({ ...doc.public_key_jwk, x: doc.public_key_jwk.y.replace(/^./, (c) => (c === "A" ? "B" : "A")) }), null, "a point off the curve");
});
