// KAI-193 L4: fixture KSP bodies for the Devices and sync screen, shaped from M21 section 10.
// The component tests and the renderer visual harness both use them. Labels are generic
// (no real host names); every time is relative to NOW.
export const NOW = Date.parse("2026-12-11T19:30:00.000Z");
const at = (msAgo) => new Date(NOW - msAgo).toISOString();

export const HOSTS = [
  { host_id: "h-book", label: "MacBook Pro", model: "MacBook Pro (M4)", self: true, online: true, last_seen_at: at(0), kairos_version: "0.9.4", schema_version: 27,
    sync_protocol: 1, github_login: "octo-user", last_sync_at: at(12_000), behind_by: 0, clock_skew_ms: 0 },
  { host_id: "h-mini", label: "Mac mini", model: "Mac mini (M4)", self: false, online: true, last_seen_at: at(4_000), kairos_version: "0.9.4", schema_version: 27,
    sync_protocol: 1, github_login: "octo-user", last_sync_at: at(4_000), behind_by: 3, clock_skew_ms: 7 * 60_000 },
  { host_id: "h-studio", label: "Mac Studio", model: "Mac Studio (M2)", self: false, online: false, last_seen_at: "2026-12-11T14:02:00.000Z", kairos_version: "0.9.1", schema_version: 25,
    sync_protocol: 1, github_login: "octo-user", last_sync_at: "2026-12-11T14:02:00.000Z", behind_by: 12, clock_skew_ms: null },
];

const cell = (host_id, state, extra = {}) => ({ host_id, state, ...extra });

/** One project per M21 section 10 state, so a single screenshot shows all seven. */
export const STATUS = {
  host_id: "h-book", pending_changes: 3, hosts: HOSTS,
  projects: [
    { project_id: "p-kairos", cells: [cell("h-book", "up_to_date", { synced_at: at(12_000) }), cell("h-mini", "syncing", { pending_changes: 3, pending_bytes: 2_400_000 }), cell("h-studio", "offline", { last_seen_at: "2026-12-11T14:02:00.000Z", behind_by: 12 })] },
    { project_id: "p-queue", cells: [cell("h-book", "up_to_date", { synced_at: at(40_000) }), cell("h-mini", "up_to_date", { synced_at: at(4_000) }), cell("h-studio", "needs_update", { update_host: "Mac Studio" })] },
    { project_id: "p-thesis", cells: [cell("h-book", "conflict", { conflicts: 2 }), cell("h-mini", "up_to_date", { synced_at: at(9_000) }), cell("h-studio", "offline", { behind_by: 12 })] },
    { project_id: "p-recipes", cells: [cell("h-book", "not_installed"), cell("h-mini", "data_only"), cell("h-studio", "offline", { behind_by: 0 })] },
    { project_id: "p-design", cells: [cell("h-book", "data_only"), cell("h-mini", "not_installed"), cell("h-studio", "offline", { behind_by: 12 })] },
  ],
};

const repo = (origin_url, path, main_head, ahead = 0, behind = 0) => ({ origin_url, path, main_head, ahead, behind });

export const CATALOG = {
  projects: [
    { project_id: "p-kairos", name: "Kairos", prefix: "KAI", hosts: [
      { host_id: "h-book", installed: true, running_agents: 3, repositories: [repo("https://github.com/octo-user/kairos.git", "~/Documents/Github/Kairos", "4f357d4f0a1b")] },
      { host_id: "h-mini", installed: true, running_agents: 1, repositories: [repo("https://github.com/octo-user/kairos.git", "~/Code/Kairos", "9f48ffd0c2d3", 0, 2)] },
      { host_id: "h-studio", installed: true, running_agents: 0, repositories: [repo("https://github.com/octo-user/kairos.git", "~/Documents/Github/Kairos", "8769f4841111", 1, 5)] },
    ] },
    { project_id: "p-queue", name: "Focus Queue", prefix: "FQ", hosts: [
      { host_id: "h-book", installed: true, running_agents: 0, repositories: [repo("git@github.com:octo-user/focus-queue.git", "~/Documents/Github/FocusQueue", "a1b2c3d4e5f6")] },
      { host_id: "h-mini", installed: true, running_agents: 0, repositories: [repo("git@github.com:octo-user/focus-queue.git", "~/Documents/Github/FocusQueue", "a1b2c3d4e5f6")] },
    ] },
    { project_id: "p-thesis", name: "Thesis", prefix: "TH", hosts: [{ host_id: "h-book", installed: true, running_agents: 0, repositories: [] }, { host_id: "h-mini", installed: true, running_agents: 0, repositories: [] }] },
    { project_id: "p-recipes", name: "Recipes", prefix: "REC", hosts: [
      { host_id: "h-mini", installed: true, running_agents: 0, repositories: [repo("https://github.com/octo-user/recipes.git", null, null)] },
      { host_id: "h-studio", installed: true, running_agents: 0, repositories: [repo("https://github.com/octo-user/recipes.git", "~/Documents/Github/recipes", "0badc0de0000")] },
    ] },
    { project_id: "p-design", name: "Design kit", prefix: "DK", hosts: [
      { host_id: "h-book", installed: true, running_agents: 0, repositories: [repo("https://github.com/octo-user/design-kit.git", null, null)] },
    ] },
  ],
};

// L2's peer.list (packages/ksp/schema/ksp/v1/peer.schema.json, final at L2's 82f5c5ca).
const syncSwitch = (over = {}) => ({ enabled: true, available: true, note: null, host_id: "h-book", label: "MacBook Pro", peer_set_id: "set-1", remote_phase: "on", ...over });
export const GITHUB_IN = { state: "signed_in", login: "octo-user", user_id: 1, guidance: null };
export const GITHUB_OUT = { state: "signed_out", login: null, user_id: null, guidance: "Sign in to GitHub" };
const member = (host_id, label, self = false) => ({
  host_id, label, github_user_id: 1, self, approved_by: "h-book", approved_at: at(86_400_000), revoked_at: null, online: true, connected: !self, dns_name: null,
});
const join = (over) => ({
  join_id: "j-1", direction: "in", host_id: "h-air", label: "MacBook Air", member_host_id: "h-book", member_label: "MacBook Pro", code: "482913",
  state: "pending", attention_id: "att-join-1", created_at: at(30_000), expires_at: at(-570_000), decided_at: null, ...over,
});
const peerList = (over = {}) => ({
  sync: syncSwitch(), github: GITHUB_IN, members: [member("h-book", "MacBook Pro", true), member("h-mini", "Mac mini"), member("h-studio", "Mac Studio")],
  candidates: [], joins: [], my_join: null, pending_joins: [], observed_at: at(0), ...over,
});
export const PEERS_MEMBER = peerList();
export const PEERS_OFF = peerList({ sync: syncSwitch({ enabled: false, remote_phase: "off" }), members: [member("h-book", "MacBook Pro", true)] });
export const PEERS_DARK = peerList({ sync: syncSwitch({ enabled: false, available: false, note: "Sync is not available in this Kairos build yet.", host_id: null, peer_set_id: null, remote_phase: "off" }), members: [] });
export const PEERS_REQUEST = peerList({ joins: [join({})], pending_joins: [join({})] });
const candidate = (host_id, label, over = {}) => ({ host_id, label, dns_name: `${host_id}.example-tailnet.ts.net`, github_user_id: 1, same_account: true, peer_set_id: "set-1", member: false, sync_protocol: 1, ...over });
const newMac = { sync: syncSwitch({ host_id: "h-air", label: "MacBook Air", peer_set_id: null }), members: [member("h-air", "MacBook Air", true)] };
export const PEERS_NEW_MAC = peerList({
  ...newMac,
  candidates: [candidate("h-book", "MacBook Pro"), candidate("h-mini", "Mac mini"), candidate("h-other", "Work Mac", { same_account: false, github_user_id: 9 }), candidate("h-lone", "Old Mac", { peer_set_id: null })],
});
const out = (state) => join({ join_id: "j-2", direction: "out", host_id: "h-air", label: "MacBook Air", code: "305771", state, attention_id: null });
export const PEERS_WAITING = peerList({ ...PEERS_NEW_MAC, my_join: out("pending") });
export const PEERS_APPROVED = peerList({ ...PEERS_NEW_MAC, members: [member("h-air", "MacBook Air", true), member("h-book", "MacBook Pro")], my_join: out("approved") });

/** L2's valid schema fixtures, verbatim bodies (fixtures/valid/peer.list.response.1|2, peer.state.event.1). */
export const L2_PEER_LIST_1 = {"sync":{"enabled":true,"available":true,"note":null,"host_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001","label":"MacBook","peer_set_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70c003","remote_phase":"on"},"github":{"state":"signed_in","login":"fixture","user_id":42,"guidance":null},"members":[{"host_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002","label":"Mac Mini","github_user_id":42,"self":true,"approved_by":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001","approved_at":"2026-12-11T22:00:00.000Z","revoked_at":null,"online":true,"connected":false,"dns_name":"mini.example-tailnet.ts.net"}],"candidates":[{"host_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002","label":"Mac Mini","dns_name":"mini.example-tailnet.ts.net","github_user_id":42,"same_account":true,"peer_set_id":null,"member":false,"sync_protocol":1}],"joins":[{"join_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70d004","direction":"in","host_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002","label":"Mac Mini","member_host_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001","member_label":"MacBook","code":"344165","state":"pending","attention_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70e005","created_at":"2026-12-11T22:00:00.000Z","expires_at":"2026-12-11T22:10:00.000Z","decided_at":null}],"my_join":null,"pending_joins":[{"join_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70d004","direction":"in","host_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002","label":"Mac Mini","member_host_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001","member_label":"MacBook","code":"344165","state":"pending","attention_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70e005","created_at":"2026-12-11T22:00:00.000Z","expires_at":"2026-12-11T22:10:00.000Z","decided_at":null}],"observed_at":"2026-12-11T22:00:00.000Z"};
export const L2_PEER_LIST_2 = {"sync":{"enabled":false,"available":false,"note":"Sync is not available in this Kairos build yet.","host_id":null,"label":"MacBook","peer_set_id":null,"remote_phase":"off"},"github":{"state":"signed_out","login":null,"user_id":null,"guidance":"Sign in to GitHub"},"members":[],"candidates":[],"joins":[],"my_join":{"join_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70d004","direction":"out","host_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002","label":"Mac Mini","member_host_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001","member_label":"MacBook","code":"344165","state":"pending","attention_id":null,"created_at":"2026-12-11T22:00:00.000Z","expires_at":"2026-12-11T22:10:00.000Z","decided_at":null},"pending_joins":[],"observed_at":"2026-12-11T22:00:00.000Z"};
export const L2_PEER_STATE_1 = {"enabled":true,"member":true,"peer_set_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70c003","sync":{"enabled":true,"available":true,"note":null,"host_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001","label":"MacBook","peer_set_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f70c003","remote_phase":"on"},"my_join":null,"pending_joins":1,"connected":["0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002"],"observed_at":"2026-12-11T22:00:00.000Z"};

export const DEVICES = {
  devices: [
    { device_id: "d-phone", label: "iPhone", access: "operate", project_scope: "all", tailscale_login: "octo@example.com", created_at: at(86_400_000),
      last_seen_at: at(60_000), revoked_at: null, connected: true },
    { device_id: "d-old", label: "Old iPad", access: "observe", project_scope: "all", tailscale_login: null, created_at: at(86_400_000 * 9),
      last_seen_at: at(86_400_000 * 9), revoked_at: at(86_400_000 * 2), connected: false },
  ],
  offers: [],
};

export const PROPOSAL = {
  repositories: [
    { origin_url: "https://github.com/octo-user/recipes.git", path: "~/Documents/Github/recipes", existing: false },
    { origin_url: "https://github.com/octo-user/recipe-data.git", path: "~/Documents/Github/recipe-data", existing: true },
  ],
};

// L3's sync.files.conflicts answer (sync-files.schema.json SyncFileConflict).
const conflict = (over) => ({
  id: "c-1", file_id: "f".repeat(32), project_id: "p-thesis", scope: "project", owner_id: "p-thesis", task_key: null, path: "dashboard.md",
  copy_path: "dashboard.conflict-macbook-pro-2026-12-10.md", kept_hlc: "1797030000000-000001-h-mini", kept_origin: "h-mini",
  copy_hlc: "1797020000000-000001-h-book", copy_origin: "h-book", created_at: "2026-12-10T10:00:00.000Z", created_by: "h-mini", resolved_at: null, ...over,
});
export const CONFLICTS = {
  conflicts: [
    conflict({ id: "c-2", scope: "task", owner_id: "t-42", task_key: "KAI-42", path: "plan.md", copy_path: "plan.conflict-mac-mini-2026-12-11.md", copy_origin: "h-mini", created_at: at(3_600_000) }),
    conflict({}),
    conflict({ id: "c-3", path: "old.md", copy_path: "old.conflict.md", resolved_at: at(60_000) }),
  ],
};

/** L3's valid schema fixture, verbatim body (fixtures/valid/sync.files.conflicts.response.1.json at L3's ab04ba6e). */
export const L3_CONFLICTS_1 = {"conflicts":[{"id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f708101","file_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","project_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f708110","scope":"task","owner_id":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f708110","task_key":"KAI-193","path":"agent-log.md","copy_path":"agent-log.conflict-Mac-Mini-2026-12-11.md","kept_hlc":"1797030000000-000001-0193a6f0-7c1e-7d2a-9b3c-4d5e6f708120","kept_origin":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f708120","copy_hlc":"1797030000000-000001-0193a6f0-7c1e-7d2a-9b3c-4d5e6f708120","copy_origin":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f708121","created_at":"2026-12-11T22:00:00.000Z","created_by":"0193a6f0-7c1e-7d2a-9b3c-4d5e6f708120","resolved_at":null}]};

/** Answers every Devices and sync row on a FakeBridge from the fixtures (or a missing-row error). */
export function answerAll(bridge, over = {}) {
  const bodies = {
    "sync.status": STATUS, "sync.catalog": CATALOG, "peer.list": PEERS_MEMBER, "peer.github": { github: GITHUB_IN }, "device.list": DEVICES,
    "sync.files.conflicts": CONFLICTS, ...over,
  };
  for (const [type, body] of Object.entries(bodies)) {
    if (body === undefined) continue;
    bridge.on(type, async () => (body instanceof Error ? body : structuredClone(body)));
  }
}

export const missing = (type) => Object.assign(new Error(`${type} is not a known type`), { code: "E_UNKNOWN_TYPE" });
