// M12 device store over real storage (KAI-094 strategy section 6.2): settings, offers, pairing,
// wrong-code burn, offer expiry, update, revoke, the 30-day idle sweep, receipts, semantic
// events, and that no pairing code reaches kairos.db.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalJwk, codeHash, normalizeCode, publicJwk, thumbprint } from "../dist/remote/crypto.js";
import { RemoteStore } from "../dist/remote/store.js";
import { ENVIRONMENT_ID, cmd, remoteStorage, webDevice } from "./remote-helpers.mjs";

const ORIGIN = "https://mac.example-tailnet.ts.net:8443";

async function setup(t, options = {}) {
  const db = await remoteStorage(t);
  return { ...db, store: new RemoteStore(db.storage, { environmentId: ENVIRONMENT_ID, ...options }) };
}

async function pairInput(code, label = "iPhone") {
  const device = await webDevice();
  const key = publicJwk(device.jwk);
  return { device, input: { code, public_key_jwk: canonicalJwk(key), key_thumbprint: thumbprint(key), label, tailscale_login: "owner@example.com", tailscale_node: "nSTABLE1" } };
}

test("M12 store: settings default off on 8443 owner-only, and configure is receipted, replayable, and evented", async (t) => {
  const { store, all } = await setup(t);
  assert.deepEqual(await store.settings(), { enabled: false, https_port: 8443, owner_only: true, keep_awake: false, ack_ct_notice: false });
  const body = cmd({ enabled: true, keep_awake: true });
  const first = await store.configure(body, "desktop");
  assert.equal(first.settings.enabled, true);
  assert.equal(first.settings.keep_awake, true);
  assert.equal(first.receipt.replayed, false);
  const again = await store.configure(body, "desktop");
  assert.equal(again.receipt.replayed, true);
  await assert.rejects(store.configure({ ...body, enabled: false }, "desktop"), (e) => e.error?.code === "E_IDEMPOTENCY_CONFLICT");
  const events = await all("SELECT type, aggregate_type, aggregate_id FROM events WHERE type = 'remote.configured'");
  assert.deepEqual(events, [{ type: "remote.configured", aggregate_type: "remote", aggregate_id: ENVIRONMENT_ID }]);
});

test("M12 store: pair_begin returns the code once, stores only its hash, and pairing consumes the offer into a device", async (t) => {
  const { store, all, dir } = await setup(t);
  const begin = await store.pairBegin(cmd({ access: "observe", project_scope: "all" }), "desktop", ORIGIN);
  assert.match(begin.code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(begin.pair_url, `${ORIGIN}/pair#c=${begin.code}`);
  const [offer] = await all("SELECT * FROM pairing_offers");
  assert.equal(offer.code_hash, codeHash(normalizeCode(begin.code)));
  const { input } = await pairInput(begin.code.toLowerCase());
  const paired = await store.pairComplete(input);
  assert.equal(paired.outcome, "paired");
  assert.equal(paired.device.access, "observe");
  assert.equal((await all("SELECT state, device_id FROM pairing_offers"))[0].state, "consumed");
  const types = (await all("SELECT type FROM events ORDER BY seq")).map((e) => e.type);
  assert.deepEqual(types, ["pairing.opened", "pairing.closed", "device.paired"]);
  // A used code is spent: the same code again is "expired", not a second device.
  assert.equal((await store.pairComplete((await pairInput(begin.code)).input)).outcome, "expired");
  // The code never reached the database, its WAL, or any event payload or receipt.
  const plain = normalizeCode(begin.code);
  for (const file of readdirSync(join(dir, "data"))) {
    const bytes = readFileSync(join(dir, "data", file)).toString("latin1");
    assert.ok(!bytes.includes(begin.code) && !bytes.includes(plain), `${file} holds the pairing code`);
  }
});

test("M12 store: a retried pair_begin cannot reveal the code again", async (t) => {
  const { store } = await setup(t);
  const body = cmd({ access: "respond", project_scope: "all" });
  const first = await store.pairBegin(body, "desktop", ORIGIN);
  await assert.rejects(store.pairBegin(body, "desktop", ORIGIN), (e) => e.error?.code === "E_PAIRING_INVALID" && e.error.details?.offer_id === first.offer_id);
});

test("M12 store: five wrong codes burn the open offer, and the right code then answers expired", async (t) => {
  const { store, all } = await setup(t);
  const begin = await store.pairBegin(cmd({ access: "respond", project_scope: "all" }), "cli", ORIGIN);
  const wrong = begin.code.startsWith("0") ? "1111-1111" : "0000-0000";
  for (let i = 1; i <= 5; i += 1) {
    const r = await store.pairComplete((await pairInput(wrong)).input);
    assert.equal(r.outcome, "invalid", `try ${i}`);
  }
  assert.deepEqual(await all("SELECT state, failed_attempts FROM pairing_offers"), [{ state: "burned", failed_attempts: 5 }]);
  const late = await store.pairComplete((await pairInput(begin.code)).input);
  assert.deepEqual(late, { outcome: "expired", state: "burned" });
  assert.equal((await all("SELECT count(*) AS n FROM devices"))[0].n, 0);
});

test("M12 store: an offer past its expiry answers expired, and the sweep expires unused offers", async (t) => {
  const { store, all } = await setup(t, { offerTtlMs: 40 });
  const a = await store.pairBegin(cmd({ access: "respond", project_scope: "all" }), "cli", ORIGIN);
  const b = await store.pairBegin(cmd({ access: "respond", project_scope: "all" }), "cli", ORIGIN);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(await store.pairComplete((await pairInput(a.code)).input), { outcome: "expired", state: "expired" });
  const swept = await store.sweep();
  assert.deepEqual(swept.expired_offers, [b.offer_id]);
  assert.deepEqual((await all("SELECT state FROM pairing_offers ORDER BY created_at")).map((r) => r.state), ["expired", "expired"]);
  assert.deepEqual((await store.list(false)).offers, []);
});

test("M12 store: cancel closes an open offer; update and revoke are receipted; a revoked device cannot be updated", async (t) => {
  const { store, all } = await setup(t);
  const offer = await store.pairBegin(cmd({ access: "respond", project_scope: "all" }), "desktop", ORIGIN);
  const cancelled = await store.pairCancel(cmd({ offer_id: offer.offer_id }), "desktop");
  assert.equal(cancelled.state, "cancelled");
  const begin = await store.pairBegin(cmd({ access: "respond", project_scope: "all" }), "desktop", ORIGIN);
  const { device } = await store.pairComplete((await pairInput(begin.code)).input);
  const project = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708191";
  const updated = await store.update(cmd({ device_id: device.device_id, label: "Alex's iPad", access: "operate", project_scope: [project] }), "desktop");
  assert.deepEqual([updated.device.label, updated.device.access, updated.device.project_scope], ["Alex's iPad", "operate", [project]]);
  const revoked = await store.revoke(cmd({ device_id: device.device_id, reason: "lost phone" }), "cli");
  assert.ok(revoked.device.revoked_at);
  await assert.rejects(store.update(cmd({ device_id: device.device_id, label: "x" }), "desktop"), (e) => e.error?.code === "E_DEVICE_REVOKED");
  assert.deepEqual((await store.list(false)).devices, []);
  assert.equal((await store.list(true)).devices.length, 1);
  const payloads = await all("SELECT payload_json FROM events WHERE type LIKE 'device.%'");
  for (const { payload_json } of payloads) assert.ok(!payload_json.includes("public_key") && !payload_json.includes("thumbprint"), payload_json);
});

test("M12 store: the sweep revokes devices unused past the idle window and leaves recent ones", async (t) => {
  const { store } = await setup(t);
  const begin = await store.pairBegin(cmd({ access: "observe", project_scope: "all" }), "desktop", ORIGIN);
  const { device } = await store.pairComplete((await pairInput(begin.code)).input);
  assert.deepEqual((await store.sweep()).revoked_devices, [], "a device seen just now stays");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const swept = await store.sweep(10);
  assert.deepEqual(swept.revoked_devices, [device.device_id]);
  assert.equal((await store.device(device.device_id)).revoked_at !== null, true);
});
