// KAI-094 lane D: the native app's pairing link and the gateway-origin
// signing rule. The QR code opens `kairos://pair?gateway=<origin>#c=<CODE>`;
// the app pairs with that origin and signs it, never its own page origin
// (`tauri://localhost`), because kairosd verifies against the origin it
// publishes (strategy 6.4 "Signature").
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { appLinkForPairUrl, appPairLink, gatewayOrigin, macName, parsePairLink } from "../dist-node/deep-link.js";
import { MemoryDeviceStore, withGateway } from "../dist-node/device-store.js";
import { GatewayClient } from "../dist-node/gateway.js";
import { exportPublicJwk, generateDeviceKey, verifyChallenge } from "../dist-node/signing.js";
import { PairScreen } from "../dist-node/ui/PairScreen.js";

const GATEWAY = "https://mac.example-tailnet.ts.net:8443";
const APP_ORIGIN = "tauri://localhost";

test("a gateway origin must be https under .ts.net, with nothing after the origin", () => {
  assert.equal(gatewayOrigin(GATEWAY), GATEWAY);
  assert.equal(gatewayOrigin(`${GATEWAY}/`), GATEWAY);
  assert.equal(gatewayOrigin("https://MAC.Example-Tailnet.TS.NET:8443"), GATEWAY, "host case folds");
  assert.equal(gatewayOrigin("https://mac.example-tailnet.ts.net"), "https://mac.example-tailnet.ts.net", "default port");
  for (const bad of [
    "http://mac.example-tailnet.ts.net:8443", // not TLS
    "https://mac.example.com:8443", // not a tailnet name
    "https://ts.net.example.com", // suffix trick
    "https://evil.example/.ts.net", // path trick
    `${GATEWAY}/pair`,
    `${GATEWAY}?x=1`,
    `${GATEWAY}#c=ABCD-EFGH`,
    "https://user@mac.example-tailnet.ts.net:8443",
    "tauri://localhost",
    "",
    "not a url",
  ]) assert.equal(gatewayOrigin(bad), null, bad);
});

test("the app link carries the gateway in the query and the code in the fragment", () => {
  assert.equal(appPairLink(GATEWAY, "k7qm 2xrd"), `kairos://pair?gateway=${GATEWAY}#c=K7QM-2XRD`);
  assert.equal(appPairLink("https://mac.example.com", "K7QM-2XRD"), null);
  assert.equal(appPairLink(GATEWAY, "nope"), null);
  assert.equal(appLinkForPairUrl(`${GATEWAY}/pair#c=K7QM-2XRD`), `kairos://pair?gateway=${GATEWAY}#c=K7QM-2XRD`, "kairosd's pair_url");
  assert.equal(appLinkForPairUrl(`${GATEWAY}/pair`), null, "no code");
  assert.equal(appLinkForPairUrl(`${GATEWAY}/other#c=K7QM-2XRD`), null, "not the pair page");
  assert.equal(appLinkForPairUrl("garbage"), null);
});

test("the deep-link parser accepts only kairos://pair with a tailnet gateway", () => {
  const link = appPairLink(GATEWAY, "K7QM-2XRD");
  assert.deepEqual(parsePairLink(link), { gateway: GATEWAY, code: "K7QM-2XRD" });
  // Forms iOS or a person may produce for the same link.
  assert.deepEqual(parsePairLink(`kairos://pair/?gateway=${GATEWAY}#c=k7qm-2xrd`), { gateway: GATEWAY, code: "K7QM-2XRD" });
  assert.deepEqual(parsePairLink(`kairos:pair?gateway=${encodeURIComponent(GATEWAY)}#c=K7QM2XRD`), { gateway: GATEWAY, code: "K7QM-2XRD" });
  assert.deepEqual(parsePairLink(`KAIROS://PAIR?gateway=${GATEWAY}#c=K7QM-2XRD`), { gateway: GATEWAY, code: "K7QM-2XRD" });
  // A good gateway with no usable code still opens the pair screen, empty.
  assert.deepEqual(parsePairLink(`kairos://pair?gateway=${GATEWAY}`), { gateway: GATEWAY, code: null });
  assert.deepEqual(parsePairLink(`kairos://pair?gateway=${GATEWAY}#c=nope`), { gateway: GATEWAY, code: null });
  for (const bad of [
    `kairos://other?gateway=${GATEWAY}#c=K7QM-2XRD`,
    `kairos://pair/x?gateway=${GATEWAY}#c=K7QM-2XRD`,
    "kairos://pair#c=K7QM-2XRD",
    "kairos://pair?gateway=https://attacker.example#c=K7QM-2XRD",
    "kairos://pair?gateway=http://mac.example-tailnet.ts.net:8443#c=K7QM-2XRD",
    `https://mac.example-tailnet.ts.net:8443/pair?gateway=${GATEWAY}#c=K7QM-2XRD`,
    "",
    "::",
  ]) assert.equal(parsePairLink(bad), null, bad);
});

test("the pair screen names the Mac by its first DNS label", () => {
  assert.equal(macName(GATEWAY), "mac");
  assert.equal(macName("https://alexs-mac-mini.example-tailnet.ts.net:8443"), "alexs-mac-mini");
});

test("tickets sign the gateway origin, never the page origin", async () => {
  const pair = await generateDeviceKey();
  const jwk = await exportPublicJwk(pair);
  const posts = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    posts.push({ url, body });
    const json = url.endsWith("/api/challenge") ? { challenge: "q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJq8M", expires_at: "x" } : { ticket: "t", expires_at: "x" };
    return { ok: true, status: 200, json: async () => json };
  };
  // The native app's page is tauri://localhost; the client is built from the link's gateway.
  const client = new GatewayClient(`${GATEWAY}/`, fetchImpl);
  assert.equal(client.origin, GATEWAY);
  await client.issueTicket("device-1", pair.privateKey);
  assert.deepEqual(posts.map((p) => p.url), [`${GATEWAY}/api/challenge`, `${GATEWAY}/api/ticket`]);
  const { challenge, signature } = posts[1].body;
  assert.equal(await verifyChallenge(jwk, GATEWAY, "device-1", challenge, signature), true, "kairosd's check passes");
  assert.equal(await verifyChallenge(jwk, APP_ORIGIN, "device-1", challenge, signature), false, "a page-origin signature would fail");
});

test("the native store adds the gateway origin; the PWA record keeps the 6.6 shape", async () => {
  const inner = new MemoryDeviceStore();
  const key = await generateDeviceKey();
  await withGateway(inner, GATEWAY).save({ device_id: "d", key, label: "iPhone", paired_at: "2026-11-30T00:00:00.000Z" });
  assert.equal(inner.device.gateway, GATEWAY);
  await inner.save({ device_id: "d", key, label: "iPhone", paired_at: "2026-11-30T00:00:00.000Z" });
  assert.equal("gateway" in inner.device, false);
});

test("the PWA pair screen offers the app link only when it has one", () => {
  const base = { initialCode: "K7QM-2XRD", defaultLabel: "iPhone", alreadyPaired: false, pair: async () => ({}), onPaired() {} };
  const link = appPairLink(GATEWAY, "K7QM-2XRD");
  const html = renderToStaticMarkup(createElement(PairScreen, { ...base, appLink: link }));
  assert.match(html, new RegExp(`<a class="app-link" href="${link.replace(/[.?]/g, "\\$&")}">Open in the Kairos app</a>`));
  assert.doesNotMatch(renderToStaticMarkup(createElement(PairScreen, { ...base, appLink: null })), /Open in the Kairos app/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(PairScreen, base)), /Open in the Kairos app/);
});
