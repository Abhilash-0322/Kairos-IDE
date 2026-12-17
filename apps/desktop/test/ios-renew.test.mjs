// KAI-226: the free-team iPhone signature is renewed before it runs out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { explain, shouldRenew, signingProject } from "../scripts/ios-renew.mjs";

const DAY = 86_400_000;

test("renews early at night, and by day only when little time is left", () => {
  const night = new Date(2026, 11, 15, 4, 30);
  const day = new Date(2026, 11, 15, 16, 30);
  const left = (now, days) => now.getTime() + days * DAY;
  assert.equal(shouldRenew(left(night, 6), night), false);
  assert.equal(shouldRenew(left(night, 4.5), night), true);
  assert.equal(shouldRenew(left(day, 4.5), day), false);
  assert.equal(shouldRenew(left(day, 1.5), day), true);
  assert.equal(shouldRenew(left(day, -3), day), true);
});

test("names the fix for each known signing failure", () => {
  assert.match(explain("error: No Accounts: Add a new account in Accounts settings."), /sign in under Xcode/);
  assert.match(explain("Your team has no devices from which to generate a provisioning profile"), /connect the iPhone/);
  assert.equal(explain("note: x\nerror: something new\n"), "error: something new");
});

test("the signing project carries the app's bundle ID and no team", () => {
  const project = signingProject("io.example.app");
  assert.match(project, /PRODUCT_BUNDLE_IDENTIFIER = "io\.example\.app"/);
  assert.doesNotMatch(project, /DEVELOPMENT_TEAM/);
});
