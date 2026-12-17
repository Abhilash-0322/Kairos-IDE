// The extended content serializer is a port of addon-serialize's string
// handler (amendment A1). On recorded content where upstream restores
// correctly, the port must emit the same bytes; where upstream fails (F1, F3,
// F4, F5), the port must restore correctly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { captureState, compareStates } from "../../terminal/comparator.mjs";
import { loadFixture } from "../../terminal/corpus.mjs";
import { createHeadlessAdapter, openModel, probe, referenceTerminal, writeAsync } from "../../terminal/harness.mjs";

async function restoreMatches(model, snapshot) {
  const term = referenceTerminal(snapshot.meta.cols, snapshot.meta.rows);
  await writeAsync(term, snapshot.payload);
  return compareStates(captureState(model.engineTerminal, probe), captureState(term, probe)).length === 0;
}

for (const file of ["vim-edit-session.json", "less-pager.json", "htop-monitor.json", "claude-code-session.json", "codex-session.json", "erase-and-edit.json", "sgr-extended.json"]) {
  test(`${file}: the port matches upstream bytes wherever upstream is right, and is right everywhere`, async () => {
    const { fixture, events } = loadFixture({ file });
    const upstream = openModel(createHeadlessAdapter({ contentSerializer: "addon-serialize" }), fixture.cols, fixture.rows);
    const port = openModel(createHeadlessAdapter({ contentSerializer: "extended" }), fixture.cols, fixture.rows);
    let identical = 0;
    let upstreamWrong = 0;
    for (let i = 0; i < events.length; i++) {
      await upstream.apply(events[i]);
      await port.apply(events[i]);
      if (i % 3 !== 2 && i !== events.length - 1) continue;
      const a = await upstream.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
      const b = await port.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
      assert.equal(await restoreMatches(port, b), true, `port restore mismatches at event ${i + 1}`);
      if (await restoreMatches(upstream, a)) {
        assert.equal(Buffer.from(b.payload).toString("latin1"), Buffer.from(a.payload).toString("latin1"), `bytes differ at event ${i + 1}`);
        identical += 1;
      } else {
        upstreamWrong += 1;
      }
    }
    assert.ok(identical + upstreamWrong > 0);
    upstream.close();
    port.close();
  });
}
