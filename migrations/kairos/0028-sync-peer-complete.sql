-- 0028-sync-peer-complete: KAI-193 lane L1, M21 section 5 (R1 B3 keeper gap). Additive only.
-- A peer's hello lists the subscribed projects it holds completely (its snapshot of them is done).
-- sync.project.remove counts a peer as keeping a project only if it is listed here, so a Mac that
-- subscribed but has not yet received the rows from before 0024 is never mistaken for a copy.
ALTER TABLE sync_peers ADD COLUMN complete_json TEXT CHECK (complete_json IS NULL OR json_valid(complete_json));
