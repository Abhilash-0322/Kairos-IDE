// Where the paired device lives (strategy 6.6): IndexedDB database
// `kairos-remote`, store `device`, key `current`, value
// `{ device_id, key, label, paired_at }`. The native app (KAI-094 lane D)
// adds `gateway`, the gateway origin, because its page origin is not the
// gateway's (withGateway below); the PWA's record keeps the 6.6 shape. IndexedDB can hold a CryptoKey
// object by structured clone without ever exporting it, which is why the key
// is not in localStorage (that only holds strings, so it would need an
// extractable key). Nothing here is a bearer credential: the private key
// cannot be read out, and the device ID alone proves nothing.

export type StoredDevice = {
  device_id: string;
  key: CryptoKeyPair;
  label: string;
  paired_at: string;
  /** The gateway origin the device paired with; absent on records from before KAI-094 lane D. */
  gateway?: string;
};

export interface DeviceStore {
  load(): Promise<StoredDevice | null>;
  save(device: StoredDevice): Promise<void>;
  /** Forget and revocation both delete the key, so a revoked phone holds nothing. */
  clear(): Promise<void>;
}

export const DB_NAME = "kairos-remote";
export const STORE_NAME = "device";
export const RECORD_KEY = "current";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

export class IndexedDbDeviceStore implements DeviceStore {
  private db: Promise<IDBDatabase> | null = null;
  private readonly factory: IDBFactory;

  constructor(factory: IDBFactory = indexedDB) {
    this.factory = factory;
  }

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise((resolve, reject) => {
      const req = this.factory.open(DB_NAME, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE_NAME)) req.result.createObjectStore(STORE_NAME); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { this.db = null; reject(req.error ?? new Error("cannot open IndexedDB")); };
    });
    return this.db;
  }

  private async run<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    const tx = db.transaction(STORE_NAME, mode);
    const result = request(op(tx.objectStore(STORE_NAME)));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
    return result;
  }

  async load(): Promise<StoredDevice | null> {
    const value = await this.run("readonly", (store) => store.get(RECORD_KEY) as IDBRequest<StoredDevice | undefined>);
    return isStoredDevice(value) ? value : null;
  }

  async save(device: StoredDevice): Promise<void> {
    await this.run("readwrite", (store) => store.put(device, RECORD_KEY));
  }

  async clear(): Promise<void> {
    await this.run("readwrite", (store) => store.delete(RECORD_KEY));
  }
}

/** A store that records `gateway` on every save: the native app's pairing store. */
export function withGateway(store: DeviceStore, gateway: string): DeviceStore {
  return {
    load: () => store.load(),
    save: (device) => store.save({ ...device, gateway }),
    clear: () => store.clear(),
  };
}

/** For tests and the mock-gateway dev mode in a browser without IndexedDB. */
export class MemoryDeviceStore implements DeviceStore {
  device: StoredDevice | null = null;
  async load(): Promise<StoredDevice | null> { return this.device; }
  async save(device: StoredDevice): Promise<void> { this.device = device; }
  async clear(): Promise<void> { this.device = null; }
}

function isStoredDevice(value: unknown): value is StoredDevice {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<StoredDevice>;
  return typeof v.device_id === "string" && typeof v.label === "string" && typeof v.paired_at === "string" &&
    typeof v.key === "object" && v.key !== null && typeof v.key.privateKey === "object" && v.key.privateKey !== null;
}
