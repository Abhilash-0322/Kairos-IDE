// M21 section 4 classes of migration 0025's tables (KAI-193 lane L2), for L1's engine
// (registerTable) and its every-table-has-a-class parity test. peer_hosts is shared: an approval
// or revocation made on one member reaches the others without another prompt. When the engine
// applies a peer_hosts change from another Mac, kairosd calls PeerService.reload(), which closes a
// revoked host's links at once. The 0025 trigger keeps revoked_at final under an UPSERT's UPDATE
// (an INSERT OR REPLACE would bypass it, so the engine must not apply peer_hosts that way).
import type { SyncEngine, SyncTableSpec } from "../../sync/contract.js";

export const PEER_SYNC_TABLES: readonly SyncTableSpec[] = Object.freeze([
  {
    // Explicit fields: the engine's capture syncs only the columns a spec lists.
    table: "peer_hosts", class: "shared", primaryKey: ["key_thumbprint"], projectOf: () => null,
    fields: ["host_id", "label", "public_key_jwk", "github_user_id", "peer_set_id", "approved_by", "approved_at", "approver_signature", "revoked_at", "revoked_by"],
  },
  { table: "peer_joins", class: "local", primaryKey: ["join_id"] },
  { table: "peer_settings", class: "local", primaryKey: ["id"] },
]);

/**
 * Registers migration 0025's tables with L1's engine and reloads the peer service whenever the
 * engine applies a peer_hosts change from another Mac (an approval or a revocation made there).
 * onApplied runs inside the apply transaction, so the reload waits until it has committed; one
 * reload covers a batch. Returns unsubscribe.
 */
export function registerPeerSync(engine: Pick<SyncEngine, "registerTable" | "onApplied">, peer: () => { reload(): Promise<void> } | null): () => void {
  for (const spec of PEER_SYNC_TABLES) engine.registerTable(spec);
  let queued = false;
  return engine.onApplied("peer_hosts", () => {
    if (queued) return;
    queued = true;
    setImmediate(() => {
      queued = false;
      void peer()?.reload().catch(() => { /* reload traces its own failures; the next change retries */ });
    });
  });
}
