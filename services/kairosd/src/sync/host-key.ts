// M21 sections 3 and 6 (KAI-193 lane L1): this host's P-256 key. The private half lives in the
// macOS Keychain (master plan §5.3: secrets only in the OS credential store) behind `KeyStore`,
// which tests replace with `memoryKeyStore()`. The key is created on first use, never at startup,
// so a kairosd that never turns sync on never touches the Keychain. L2 signs gateway challenges
// and join requests with it.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import type { HostKey } from "./contract.js";

export const KEYCHAIN_HOST_KEY_SERVICE = "ai.kairos.host-key";

/** Where the private key (PKCS#8 DER, base64) is kept, per host_id. */
export interface KeyStore {
  get(account: string): Promise<string | null>;
  set(account: string, secret: string): Promise<void>;
}

/** Tests and non-macOS development: a key that lives only in this process. */
export function memoryKeyStore(): KeyStore & { readonly items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    get: async (account) => items.get(account) ?? null,
    set: async (account, secret) => void items.set(account, secret),
  };
}

/**
 * The login Keychain through `/usr/bin/security`. The secret is written through `security -i` on
 * stdin, so it never appears in a process argument list.
 */
/** `security` exits 44 when the item does not exist; only that answer means "make a key". */
export const SECURITY_ITEM_NOT_FOUND = 44;

export function keychainKeyStore(service: string = KEYCHAIN_HOST_KEY_SERVICE, bin = "/usr/bin/security", timeoutMs = 10_000): KeyStore {
  const safe = (text: string): string => {
    if (!/^[A-Za-z0-9._@+/=-]+$/.test(text)) throw new Error("keychain item names and secrets must be plain base64 or identifier text");
    return text;
  };
  return {
    // R1 M6: a timeout or any other failure must not read as "no key", or the caller would make a
    // new key and peers that pinned the old one would refuse this Mac. Only exit 44 is "not found".
    get: (account) =>
      new Promise((resolve, reject) => {
        execFile(bin, ["find-generic-password", "-a", safe(account), "-s", safe(service), "-w"], { timeout: timeoutMs }, (error, stdout) => {
          if (error === null) {
            const secret = stdout.trim();
            if (secret === "") reject(new Error("security find-generic-password answered an empty secret"));
            else resolve(secret);
            return;
          }
          const failed = error as unknown as { code?: number | string; killed?: boolean; signal?: string | null };
          if (failed.code === SECURITY_ITEM_NOT_FOUND && failed.killed !== true) resolve(null);
          else reject(new Error(`security find-generic-password failed (${failed.killed === true || failed.signal ? "timed out" : `exit ${String(failed.code)}`}); the host key was left as it is`));
        });
      }),
    set: (account, secret) =>
      new Promise((resolve, reject) => {
        const child = spawn(bin, ["-i"], { stdio: ["pipe", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
        const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        child.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          if (code === 0 && !/error/i.test(stderr)) resolve();
          else reject(new Error(`security add-generic-password failed (exit ${String(code)})`));
        });
        child.stdin.end(`add-generic-password -U -a ${safe(account)} -s ${safe(service)} -w ${safe(secret)}\n`);
      }),
  };
}

/** Where sync keeps its key on this OS. Only macOS has a store so far; elsewhere sync says so and never falls back to a file. */
export function systemKeyStore(platform: NodeJS.Platform = process.platform): KeyStore {
  if (platform === "darwin") return keychainKeyStore();
  const refuse = async (): Promise<never> => {
    throw new Error(`Sync keeps its key in the macOS Keychain and is not available on ${platform === "win32" ? "Windows" : platform}`);
  };
  return { get: refuse, set: refuse };
}

const b64url = (buf: Buffer): string => buf.toString("base64url");

/** RFC 7638 thumbprint of a P-256 public JWK. */
export function jwkThumbprint(jwk: { crv: string; kty: string; x: string; y: string }): string {
  return b64url(createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest());
}

/** Verifies an ES256 (IEEE P1363, base64url) signature against a public JWK. */
export function verifyHostSignature(jwk: { kty: "EC"; crv: "P-256"; x: string; y: string }, data: Uint8Array | string, signature: string): boolean {
  try {
    const key = createPublicKey({ key: jwk, format: "jwk" });
    return cryptoVerify("sha256", typeof data === "string" ? Buffer.from(data) : data, { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

function hostKeyFrom(privateKey: KeyObject): HostKey {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" }) as { kty: "EC"; crv: "P-256"; x: string; y: string };
  const pub = { kty: "EC" as const, crv: "P-256" as const, x: jwk.x, y: jwk.y };
  const thumb = jwkThumbprint(pub);
  return {
    sign: (data) => b64url(cryptoSign("sha256", typeof data === "string" ? Buffer.from(data) : data, { key: privateKey, dsaEncoding: "ieee-p1363" })),
    publicJwk: () => ({ ...pub }),
    thumbprint: () => thumb,
  };
}

/** Loads this host's key from `store`, creating and storing it on first use. */
export async function loadHostKey(hostId: string, store: KeyStore): Promise<HostKey> {
  const existing = await store.get(hostId);
  if (existing !== null) {
    return hostKeyFrom(createPrivateKey({ key: Buffer.from(existing, "base64"), format: "der", type: "pkcs8" }));
  }
  return newHostKey(hostId, store);
}

/**
 * Makes a fresh P-256 key for the same host_id and replaces the stored one (the Keychain item is
 * updated in place). L2 uses it so a revoked Mac can rejoin with a new key; host_id never changes.
 */
export async function rotateHostKey(hostId: string, store: KeyStore): Promise<HostKey> {
  return newHostKey(hostId, store);
}

async function newHostKey(hostId: string, store: KeyStore): Promise<HostKey> {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  await store.set(hostId, (privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64"));
  // Read back, so a Keychain that silently refused the write fails here, not at the next restart.
  const stored = await store.get(hostId);
  if (stored === null) throw new Error("the host key could not be stored");
  return hostKeyFrom(createPrivateKey({ key: Buffer.from(stored, "base64"), format: "der", type: "pkcs8" }));
}
