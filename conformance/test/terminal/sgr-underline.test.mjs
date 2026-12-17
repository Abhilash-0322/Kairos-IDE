// F6 (KAI-007, found 2026-11-12 by independent review): xterm 6.0.0's
// ExtendedAttrs.underlineColor setter masks SGR 59 into 0x3ffffff, which the
// engine's predicates read as RGB white, so a cell whose underline colour is
// default via SGR 0 must never be restored by emitting 59. The serializer
// resets and re-asserts instead. The corpus fixture's 59-sourced defaults
// round-trip either way (model and restore share the engine quirk), so the
// pre-fix bug only showed on the reset-sourced pattern covered here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { headlessRestore } from "../../terminal/cases.mjs";
import { captureState, compareStates, formatMismatches } from "../../terminal/comparator.mjs";
import { createHeadlessAdapter, openModel, probe, referenceTerminal, writeAsync } from "../../terminal/harness.mjs";

const encoder = new TextEncoder();

async function snapshotRestore(before) {
  const adapter = createHeadlessAdapter({ contentSerializer: "extended" });
  const model = openModel(adapter, 80, 24);
  await model.apply({ kind: "output", seq: 1, bytes: encoder.encode(before), replay: false });
  const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
  if (!snapshot.ok) throw new Error(`snapshot ${snapshot.reason}`);
  const restored = await headlessRestore(snapshot.meta, snapshot.payload);
  return { model, snapshot, restored };
}

/** Every SGR parameter block in the payload, split into parameters. */
function sgrParams(payload) {
  const text = new TextDecoder().decode(payload);
  const out = [];
  for (const match of text.matchAll("\x1b\\[([0-9;:]*)m")) {
    out.push(...match[1].split(";"));
  }
  return out;
}

async function assertRoundTrip(before, tail) {
  const { model, restored } = await snapshotRestore(before);
  const staticMismatches = compareStates(captureState(model.engineTerminal, probe), captureState(restored, probe));
  assert.deepEqual(staticMismatches, [], `static:\n${formatMismatches(staticMismatches)}`);
  const reference = referenceTerminal(80, 24);
  await writeAsync(reference, before + tail);
  await writeAsync(restored, tail);
  const continuation = compareStates(captureState(reference, probe), captureState(restored, probe), { tailAfterRestore: true });
  assert.deepEqual(continuation, [], `continuation:\n${formatMismatches(continuation)}`);
  restored.dispose?.();
  reference.dispose?.();
  model.close();
}

test("F6: underline colour defaulted by SGR 0 does not restore as RGB white", async () => {
  // B's underline colour is default (raw 0). The pre-fix port emitted
  // `4;59`, which the engine stored as 0x3ffffff: white, probe-visible.
  await assertRoundTrip("\x1b[58:5:196m\x1b[4:3mA\x1b[0m\x1b[4mB", "C");
});

test("F6: the payload never emits SGR 59", async () => {
  const { snapshot, model } = await snapshotRestore("\x1b[58:5:196m\x1b[4:3mA\x1b[0m\x1b[4mB");
  const params = sgrParams(snapshot.payload);
  assert.ok(!params.includes("59"), `payload must not emit SGR 59; saw: ${params.join(",")}`);
  model.close();
});

test("underline style and colour transitions round-trip (extended serializer)", async () => {
  const before =
    "\x1b[4:1;58:5:1msingle-pal \x1b[4:2;58:2::10:200:30mdouble-rgb \x1b[0m\x1b[4mplain-default " +
    "\x1b[4:5;58:2::255:255:255mdashed-white \x1b[0;4:4mdotted-default\x1b[0m";
  await assertRoundTrip(before, " tail");
});

test("SGR-59-sourced defaults keep round-tripping (engine quirk is bug-for-bug)", async () => {
  // The corpus pattern: 59 sets 0x3ffffff in the model too, so probe and
  // restore agree on "white". The serializer must keep emitting a colour
  // (58:2::255:255:255), not take the reset path, so restored == model.
  await assertRoundTrip("\x1b[4;58:5:196mred \x1b[59mvia-59 \x1b[0m\x1b[4mplain", "!");
});

test("F7: the live pen's underline colour survives the cut into the continuation", async () => {
  // Snapshot while the pen carries 58:5:196; the tail keeps printing under it.
  // SGR 58 sets _curAttrData.extended without the bg HAS_EXTENDED bit, so the
  // pen probe read -1 and the restored terminal printed with default colour.
  await assertRoundTrip("\x1b[58:5:196m\x1b[4:3mcol", "oured\x1b[0m");
});

test("F7: pen colour survives a cut inside the underline SGR itself", async () => {
  // The sweep's failing shape: the cut lands mid-CSI, so the pen in force is
  // underline-off with 58:5:196, and the tail completes 4:3.
  await assertRoundTrip("\x1b[58:5:196m\x1b[4", ":3mcoloured\x1b[0m");
});
