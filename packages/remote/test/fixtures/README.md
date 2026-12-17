# Tailscale CLI fixtures

Recorded on 2026-11-27 on the development Mac (Homebrew `tailscale` 1.96.4, Running), with read-only commands, then redacted: hostnames, tailnet name, logins, display names, IPs, endpoints, node and disco keys, stable IDs, and numeric IDs are replaced with stable fake values (`mac.example-tailnet.ts.net`, `100.64.0.x`, `192.0.2.x`, `owner@example.com`, `nExampleNCNTRL`, `1000000000000001`).

| File | Source |
|---|---|
| `status-running.json` | `tailscale status --json` |
| `whois-peer.json` | `tailscale whois --json <iOS peer IP>` |
| `serve-empty.json` | `tailscale serve status --json` with nothing served |
| `serve-foreground.json` | `tailscale serve status --json` while the live test's foreground `serve --https=8443` ran |
| `version-homebrew.txt` | `tailscale version` |

Hand-crafted from the recorded files (states this Mac cannot be put in without changing its Tailscale setup):

| File | State |
|---|---|
| `status-needs-login.json` | Logged out, pending auth URL, a health line carrying a fake auth key |
| `status-stopped.json` | Disconnected (`tailscale down`) |
| `status-needs-machine-auth.json` | Waiting for admin approval |
| `status-magicdns-off.json` | MagicDNS off (so no cert domains) |
| `status-https-off.json` | MagicDNS on, HTTPS certificates off |
| `status-https-cap-only.json` | `https` capability present before `CertDomains` is filled |
| `status-tagged.json` | Node tagged `tag:server`, owned by `tagged-devices` |
| `status-big-userid.json` | `UserID` 2^53+1, beside a user whose ID 2^53 is what a naive `JSON.parse` would round it to |
| `status-health.json` | A health warning carrying an auth URL and a token |
| `serve-port-conflict.json` | Another app's background routes on 443 and 8443, and a TCP forward on 10000 |
| `serve-funnel.json` | Funnel on 443 (background) and on a foreground 8443 route |
| `whois-tagged.json` | A tagged peer |
| `version-app-gui.txt` | Approximate text of the app binary run without `TAILSCALE_BE_CLI=1` (exit 0, not a version); the App Store and Standalone variants are not installed here |

KAI-190: `status-peers.json` is hand-crafted in the same redacted shape. It holds this Mac, an online Mac mini whose host name has a curly apostrophe, an offline Linux tower with a last-seen time, an iPhone that reports `localhost`, and a peer without an ID.
