// Where the CLI finds kairosd: the per-user support folder, its KSP endpoint,
// and `ksp.token` (M1 sections 2, 4.1 and 4.4). The layout comes from
// kairosd's own path functions, so the two can never disagree.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultSupport, kspEndpoint, layoutFor } from "@kairos/kairosd";

export type Endpoint = {
  support: string;
  socket: string;
  tokenPath: string;
  /** The CLI's command journal: one file per command_id it has sent (journal.ts). */
  journalDir: string;
};

export type EndpointOptions = { support?: string | undefined; socket?: string | undefined; env?: NodeJS.ProcessEnv };

/**
 * `--support` (or KAIROS_SUPPORT) overrides the support folder, as kairosd's
 * own `--support` does; the endpoint then stays under it. `--socket` (or
 * KAIROS_KSP_SOCKET) overrides only the socket path.
 */
export function resolveEndpoint({ support, socket, env = process.env }: EndpointOptions = {}): Endpoint {
  const override = support ?? env["KAIROS_SUPPORT"];
  const root = override ?? defaultSupport();
  const layout = layoutFor(root);
  const installId = existsSync(layout.installId) ? readFileSync(layout.installId, "utf8").trim() : "";
  const path = socket ?? env["KAIROS_KSP_SOCKET"] ?? kspEndpoint(layout, installId, { supportOverridden: override !== undefined }).path;
  return { support: root, socket: path, tokenPath: layout.kspToken, journalDir: join(root, "cli", "commands") };
}

/** kairosd's files are missing or unreadable for this user. */
export class EndpointError extends Error {}

/** Reads `ksp.token` the way any same-user client does. The value never reaches a log or the journal. */
export function readToken(endpoint: Endpoint): string {
  try {
    return readFileSync(endpoint.tokenPath, "utf8");
  } catch (error) {
    throw new EndpointError(`cannot read ${endpoint.tokenPath} (${(error as NodeJS.ErrnoException).code ?? String(error)}); is kairosd installed and started for this user?`);
  }
}
