// Writer leases, M1 section 8 (KAI-012 as M1 integrator, refined 2026-11-15
// to match M4 section 6.4 at KAI-022 12d6cc0):
// 1. The holder is one (KSP connection, view_id) pair.
// 2. An acquire raises lease_gen only when the holder changes; the holder's
//    own re-acquire is idempotent and returns the same generation.
// 3. E_LEASE_HELD only when a different holder holds it on a live
//    connection; `takeover: true` overrides.
// 4. Input and resize are accepted only from the holder's connection at the
//    current generation. After the holder's connection closes, nothing is
//    accepted until the next acquire.
// 5. A kairosd restart releases every lease (this table is memory only), and
//    adoption raises the generation (`fence`).
// 6. An acquire the host did not apply leaves no holder (KAI-089): `abandon`
//    clears the holder it wrote and keeps the raised generation.

export type LeaseKey = { session_id: string; runtime_epoch: number };

type Entry = { gen: number; holder: object | null; view_id: string | null };

export type AcquireResult = { ok: true; lease_gen: number } | { ok: false; code: "E_LEASE_HELD" };

const keyOf = (key: LeaseKey) => `${key.session_id}\u0000${key.runtime_epoch}`;

export class LeaseTable {
  #entries = new Map<string, Entry>();

  /** `connection` is any object identifying the KSP connection; `startGen` seeds a session's first generation. */
  acquire(key: LeaseKey, connection: object, viewId: string, takeover: boolean, startGen = 0): AcquireResult {
    const id = keyOf(key);
    const entry = this.#entries.get(id) ?? { gen: startGen, holder: null, view_id: null };
    if (entry.holder === connection && entry.view_id === viewId) {
      return { ok: true, lease_gen: entry.gen }; // Rule 2: same holder, same generation.
    }
    if (entry.holder !== null && !takeover) {
      return { ok: false, code: "E_LEASE_HELD" }; // Rule 3: a different holder on a live connection.
    }
    entry.gen += 1;
    entry.holder = connection;
    entry.view_id = viewId;
    this.#entries.set(id, entry);
    return { ok: true, lease_gen: entry.gen };
  }

  /** The live holder, if any: lets the caller audit a takeover (outline 2.6). */
  holder(key: LeaseKey): { connection: object; view_id: string | null } | null {
    const entry = this.#entries.get(keyOf(key));
    return entry === undefined || entry.holder === null ? null : { connection: entry.holder, view_id: entry.view_id };
  }

  /**
   * KAI-089: undoes a holder change whose host `lease.set` failed. Clears the
   * holder only if this acquire still holds it at `gen` (a later takeover
   * stands), and keeps the raised generation: lease_gen never goes down.
   */
  abandon(key: LeaseKey, connection: object, viewId: string, gen: number): boolean {
    const entry = this.#entries.get(keyOf(key));
    if (!entry || entry.holder !== connection || entry.view_id !== viewId || entry.gen !== gen) return false;
    entry.holder = null;
    entry.view_id = null;
    return true;
  }

  /** Ends every lease this connection holds. The generation stays, so the next acquire fences the old holder. */
  releaseConnection(connection: object): LeaseKey[] {
    const released: LeaseKey[] = [];
    for (const [id, entry] of this.#entries) {
      if (entry.holder === connection) {
        entry.holder = null;
        entry.view_id = null;
        const [session_id, epoch] = id.split("\u0000");
        released.push({ session_id: session_id as string, runtime_epoch: Number(epoch) });
      }
    }
    return released;
  }

  /** For `terminal.input` and `terminal.resize`: null when allowed, else the error code. */
  check(key: LeaseKey, connection: object, leaseGen: unknown): null | "E_LEASE_FENCED" {
    const entry = this.#entries.get(keyOf(key));
    if (!entry || entry.holder !== connection || leaseGen !== entry.gen) {
      return "E_LEASE_FENCED";
    }
    return null;
  }

  /**
   * M1 section 7 row 1: on adoption, raise the generation past the host's so
   * no client of an earlier coordinator can write. Nobody holds the result.
   */
  fence(key: LeaseKey, hostGen: number): number {
    const id = keyOf(key);
    const entry = this.#entries.get(id) ?? { gen: 0, holder: null, view_id: null };
    entry.gen = Math.max(entry.gen, hostGen) + 1;
    entry.holder = null;
    entry.view_id = null;
    this.#entries.set(id, entry);
    return entry.gen;
  }

  generation(key: LeaseKey): number | null {
    return this.#entries.get(keyOf(key))?.gen ?? null;
  }

  /** Drops a session's lease state when its runtime ends. */
  forget(key: LeaseKey): void {
    this.#entries.delete(keyOf(key));
  }
}
