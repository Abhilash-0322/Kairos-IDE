-- 0025-peer-hosts: KAI-193 lane L2, M21 section 6 (trust, discovery, joining). Additive only:
-- three new tables, no existing table or row changes, so every existing reader and writer stays
-- valid and sync stays off until the user turns it on.
--
-- peer_hosts    SHARED (M21 section 4): the peer set's members, one row per approved host key.
--               L1's sync engine captures and replicates it, so the other members accept an
--               approved host without another prompt. A key is approved once: rejoining after a
--               revocation needs a new key, so a new row (key_thumbprint is the primary key).
--               revoked_at only ever goes from NULL to a time. The trigger below drops any later
--               write that would clear it, so a revocation always wins over a concurrent edit of
--               the same row, on every host, whatever order the changes arrive in.
--   host_id            the member's host_id (L1's host identity, UUIDv7)
--   label              the member's name ("Mac Mini"), as approved
--   public_key_jwk     canonical P-256 public JWK (RFC 8785 member order, no private part)
--   github_user_id     the GitHub account's numeric ID (`gh api user`), the peer set's account key
--   peer_set_id        the peer set this approval belongs to (UUIDv7, made by its first Mac)
--   approved_by        host_id of the approving member (the host itself for the first Mac)
--   approved_at        ISO time of the approval
--   approver_signature ES256 by approved_by's key over M21's approval message (peer/crypto.ts)
--   revoked_at / revoked_by  ISO time and revoking member's host_id; NULL while a member
--
-- peer_joins    LOCAL: join requests this Mac received (direction 'in', on a member) or sent
--               (direction 'out', on a joining Mac), with both nonces so both Macs compute the
--               same six-digit code. Never synced; a decided or expired join stays for history.
--
-- peer_settings LOCAL: the sync switch (M21 section 6 "The sync switch") and this Mac's peer set.
--               One row (id 1); absent means sync off and no peer set.
--
-- Tests: services/kairosd/test/peer-store.test.mjs, services/kairosd/test/peer-gateway.test.mjs.
CREATE TABLE peer_hosts (
  key_thumbprint     TEXT PRIMARY KEY,
  host_id            TEXT NOT NULL,
  label              TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 64),
  public_key_jwk     TEXT NOT NULL CHECK (json_valid(public_key_jwk)),
  github_user_id     INTEGER NOT NULL CHECK (github_user_id > 0),
  peer_set_id        TEXT NOT NULL,
  approved_by        TEXT NOT NULL,
  approved_at        TEXT NOT NULL,
  approver_signature TEXT NOT NULL,
  revoked_at         TEXT,
  revoked_by         TEXT
);
CREATE INDEX peer_hosts_host ON peer_hosts (host_id);

-- A revocation is final for that key: any update that would clear revoked_at is ignored.
CREATE TRIGGER peer_hosts_revocation_final BEFORE UPDATE OF revoked_at ON peer_hosts
WHEN OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TABLE peer_joins (
  join_id         TEXT PRIMARY KEY,
  direction       TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  host_id         TEXT NOT NULL,
  label           TEXT NOT NULL,
  public_key_jwk  TEXT NOT NULL CHECK (json_valid(public_key_jwk)),
  key_thumbprint  TEXT NOT NULL,
  github_user_id  INTEGER NOT NULL,
  joiner_nonce    TEXT NOT NULL,
  member_nonce    TEXT NOT NULL,
  member_host_id  TEXT NOT NULL,
  member_label    TEXT NOT NULL,
  member_key_jwk  TEXT NOT NULL CHECK (json_valid(member_key_jwk)),
  member_origin   TEXT,
  peer_set_id     TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'expired')),
  attention_id    TEXT,
  created_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  decided_at      TEXT
);
CREATE INDEX peer_joins_open ON peer_joins (state, direction);

CREATE TABLE peer_settings (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  enabled     INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  -- L3 (M21 section 7): keep every evidence file in sync, not just the recent ones. Off by default.
  keep_all_evidence INTEGER NOT NULL DEFAULT 0 CHECK (keep_all_evidence IN (0, 1)),
  peer_set_id TEXT,
  updated_at  TEXT NOT NULL
);
