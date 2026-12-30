# @kairos/remote-web: the phone PWA

The Kairos web app a phone opens over the tailnet. The remote gateway in `kairosd` serves it at `https://<mac>.<tailnet>.ts.net:8443/` from its `remote-web/` payload. The design and contract are in the KAI-094 strategy: section 4.3 covers the screens, 6.4 the gateway HTTP and WebSocket contract, and 6.6 this bridge.

## Build and test

| Command | Output |
|---|---|
| `pnpm exec tsc -b apps/remote-web` | `dist-node/`, the modules the node tests import |
| `pnpm --filter @kairos/remote-web run build:web` | `dist/`, the PWA the gateway serves (relative base, no external URLs) |
| `node --test "test/**/*.test.mjs"` (in this folder) | Unit and mock-gateway tests |
| `node dev/phone-run.mjs --out <dir>` (after `build:web`) | Headless Chrome at 390x844 walks pair, Home, agent, Take control, banner, Dismiss, revoke, and observe access; writes screenshots and `report.json` |
| `pnpm --filter @kairos/remote-web run mock` (after `build:web`) | Mock gateway on `http://127.0.0.1:5199`; prints a pair URL to open in a browser |

## Layout

| Path | Role |
|---|---|
| `src/signing.ts` | Non-extractable P-256 device key; the 6.4 signing input and P1363 signature |
| `src/device-store.ts` | IndexedDB `kairos-remote` / `device` / `current` (6.6) |
| `src/gateway.ts`, `src/pairing.ts` | `POST /api/pair`, `/api/challenge`, `/api/ticket`; fragment scrub |
| `src/ws-transport.ts`, `src/connect.ts` | KSP over the gateway WebSocket; ticket in the subprotocol; `hello` as role `remote` |
| `src/control.ts` | One control connection: backoff 1, 2, 5, 10, 30 s, cursor resume, revocation |
| `src/bridge.ts`, `src/terminal.ts` | The renderer's `KairosBridge` over the gateway, gated by `remote.whoami` access |
| `src/model.ts`, `src/ui/` | Home model and screens |
| `src/terminal-stream.ts` | Copy of the desktop's `TerminalStream` (desktop has no package exports) |
| `public/` | Manifest, app-shell-only service worker, icons (built by `apps/desktop/scripts/make-icons.py`) |
| `dev/` | Mock gateway, a minimal RFC 6455 server for it, the headless phone run |

## Decisions worth knowing

- **No answer operation.** "Needs you" items offer Open agent. `respond` and `operate` devices can also Dismiss, which sends `attention.set` with `op: "acknowledge"`. Approvals and questions are answered in the terminal through Take control, which needs `operate`. This follows the KAI-094 lead's ruling of 2026-11-27.
- **The phone never resizes the Mac's terminal.** It scales the font so the Mac's columns fit the screen width. Leaving the agent view or tapping Give control back closes the terminal connection, and closing it releases the lease.
- **Strict CSP.** The gateway CSP has no `'unsafe-inline'`. xterm's runtime `<style>` elements are mirrored into constructable stylesheets (`src/ui/csp-styles.ts`), so the terminal renders anyway.
- **`src/desktop-fit.ts`** is compiled only by the root typecheck. It fails if this bridge's types drift from `apps/desktop/src/renderer/bridge.ts`.
