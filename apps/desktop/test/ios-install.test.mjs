// KAI-114: ios:install picks the paired physical iPhone from devicectl's listing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pairedPhones } from "../scripts/ios-install.mjs";

test("ios:install picks paired physical iPhones only", () => {
  const device = (udid, reality, pairingState, platform = "iOS") => ({
    hardwareProperties: { udid, reality, platform }, connectionProperties: { pairingState }, deviceProperties: { name: `phone ${udid}` } });
  const listing = { result: { devices: [
    device("phone-1", "physical", "paired"),
    device("sim-1", "simulated", "paired"),
    device("phone-2", "physical", "unpaired"),
    device("watch-1", "physical", "paired", "watchOS"),
  ] } };
  assert.deepEqual(pairedPhones(listing), [{ udid: "phone-1", name: "phone phone-1" }]);
  assert.deepEqual(pairedPhones({}), []);
});
