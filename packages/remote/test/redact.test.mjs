// Strategy sections 5 and 6.1: auth keys and login-URL secrets never survive redaction, and
// RemoteError carries a fixed code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteError, isRemoteError, redact } from "@kairos/remote";

test("auth keys of every shape are removed", () => {
  for (const key of ["tskey-auth-kEXAMPLE-notarealkey", "tskey-EXAMPLEnotreal", "tskey-client-kEXAMPLE-fake", "tskey-api-kEXAMPLE-fake"]) {
    const out = redact(`tailscale up --authkey=${key} failed`);
    assert.doesNotMatch(out, new RegExp(key.slice(6)));
    assert.match(out, /tskey-\[redacted\]/);
  }
});

test("login URL one-time paths and secret query values are removed; the host stays", () => {
  assert.equal(redact("To authenticate, visit:\n\n\thttps://login.tailscale.com/a/1a2b3c4d5e6f\n"), "To authenticate, visit:\n\n\thttps://login.tailscale.com/a/[redacted]\n");
  assert.equal(redact("see https://controlplane.tailscale.com/a/abc?x=1"), "see https://controlplane.tailscale.com/a/[redacted]");
  assert.equal(redact("https://example.com/cb?code=s3cret&state=ok&token=t0k"), "https://example.com/cb?code=[redacted]&state=ok&token=[redacted]");
  assert.equal(redact("https://user:pa55@host.example/x"), "https://[redacted]@host.example/x");
});

test("private keys are removed; public node keys and plain text are untouched", () => {
  assert.equal(redact("privkey:0123abcd nodekey:0123abcd"), "privkey:[redacted] nodekey:0123abcd");
  assert.equal(redact("Some peers are offline."), "Some peers are offline.");
});

test("RemoteError has a name, a fixed code, and optional details", () => {
  const error = new RemoteError("E_PORT_IN_USE", "port taken", { port: 8443 });
  assert.ok(error instanceof Error);
  assert.ok(isRemoteError(error));
  assert.equal(error.name, "RemoteError");
  assert.equal(error.code, "E_PORT_IN_USE");
  assert.deepEqual(error.details, { port: 8443 });
  assert.equal(isRemoteError(new Error("x")), false);
});
