-- M12 remote access (KAI-094 strategy section 6.2): the saved remote switch, paired devices, and
-- pairing offers. Forward only (M5 section 7). Times are RFC 3339 UTC text with milliseconds, as
-- KSP sends them. No secret is stored: offers keep only the SHA-256 of their code, and devices keep
-- only a public key, so a copy of kairos.db holds nothing a phone could replay. Devices are never
-- deleted (revocation keeps the row), so the offer's device reference is ON DELETE RESTRICT (M5).
CREATE TABLE remote_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  https_port INTEGER NOT NULL DEFAULT 8443 CHECK (https_port BETWEEN 1 AND 65535),
  owner_only INTEGER NOT NULL DEFAULT 1 CHECK (owner_only IN (0, 1)),
  keep_awake INTEGER NOT NULL DEFAULT 0 CHECK (keep_awake IN (0, 1)),
  ack_ct_notice INTEGER NOT NULL DEFAULT 0 CHECK (ack_ct_notice IN (0, 1)),
  updated_at TEXT NOT NULL
);
CREATE TABLE devices (
  device_id TEXT PRIMARY KEY,                 -- UUIDv7
  label TEXT NOT NULL,
  public_key_jwk TEXT NOT NULL,               -- P-256 public JWK, JCS-canonical
  key_thumbprint TEXT NOT NULL UNIQUE,        -- RFC 7638, SHA-256, base64url
  access TEXT NOT NULL CHECK (access IN ('observe', 'respond', 'operate')),
  project_scope TEXT NOT NULL,                -- JSON: "all" or ["<project_id>", ...]
  tailscale_login TEXT,
  tailscale_node TEXT,                        -- whois Node.StableID at pairing, when known
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT,
  revoked_reason TEXT
);
CREATE TABLE pairing_offers (
  offer_id TEXT PRIMARY KEY,                  -- UUIDv7
  code_hash TEXT NOT NULL,                    -- SHA-256 of normalized code; the code itself is never stored
  access TEXT NOT NULL CHECK (access IN ('observe', 'respond', 'operate')),
  project_scope TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('open', 'consumed', 'cancelled', 'expired', 'burned')),
  device_id TEXT REFERENCES devices(device_id) ON DELETE RESTRICT
);
