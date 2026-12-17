// A test model of kairosd's attach stages (M3 section 9) over a bounded host
// ring, used to prove the adapter and ClientBinding support exactly-once
// delivery, gap recovery, and tail expiry (KAI-007 SC9). It is not product
// code; KAI-010 builds the real coordinator path.

export class Ring {
  constructor(capacity) {
    this.capacity = capacity;
    this.events = [];
  }
  push(event) {
    this.events.push(event);
    if (this.events.length > this.capacity) this.events.shift();
  }
  get oldestSeq() {
    return this.events[0]?.seq ?? 1;
  }
  get headSeq() {
    return this.events.at(-1)?.seq ?? 0;
  }
  /** M2 section 7.8: from_seq below oldest_seq is E_SEQ_EXPIRED. */
  subscribe(fromSeq) {
    if (fromSeq < this.oldestSeq) return { error: "E_SEQ_EXPIRED" };
    return { events: this.events.filter((e) => e.seq >= fromSeq) };
  }
}

/**
 * Attaches a client: snapshot at N, subscribe from N+1, install, apply the
 * tail exactly once. On E_SEQ_EXPIRED it restarts from a newer snapshot, up to
 * 3 times, then reports tail_expired. `between` runs after each snapshot,
 * letting a test advance the ring while the snapshot is in flight.
 */
export async function attach({ model, ring, binding, terminal, between = async () => {} }) {
  const log = [];
  for (let attempt = 0; attempt <= 3; attempt++) {
    const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
    if (!snapshot.ok) return { ok: false, reason: snapshot.reason, log };
    await between(attempt);
    const sub = ring.subscribe(snapshot.meta.seq + 1);
    if (sub.error) {
      log.push({ attempt, error: sub.error, seq: snapshot.meta.seq });
      continue;
    }
    if (terminal.cols !== snapshot.meta.cols || terminal.rows !== snapshot.meta.rows) terminal.resize(snapshot.meta.cols, snapshot.meta.rows);
    await binding.install({ meta: snapshot.meta, payload: snapshot.payload }, { cols: snapshot.meta.cols, rows: snapshot.meta.rows });
    for (const event of sub.events) {
      const outcome = binding.apply(event);
      if (outcome !== "applied") return { ok: false, reason: `unexpected ${outcome}`, log };
    }
    await binding.drain();
    log.push({ attempt, installed: snapshot.meta.seq, applied: binding.appliedSeq });
    return { ok: true, log };
  }
  return { ok: false, reason: "tail_expired", log };
}
