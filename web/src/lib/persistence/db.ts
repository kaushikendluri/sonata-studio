/**
 * IndexedDB access layer.
 *
 * Object stores:
 *   projects   — ProjectDoc, keyed by id
 *   blobs      — raw audio Blobs, keyed by AudioFile.id (kept out of the doc so
 *                snapshots/versions stay cheap to clone)
 *   versions   — VersionEntry, indexed by projectId
 *   chat       — ChatMessage, indexed by projectId
 *   aiActions  — AiActionRecord, indexed by projectId
 *   comments   — Comment, indexed by projectId
 *   samples    — SampleRecord
 *   kv         — settings and other singletons
 *
 * Everything is promise-wrapped; no external dependency.
 */

const DB_NAME = "sonata-studio";
const DB_VERSION = 1;

export type StoreName =
  | "projects"
  | "blobs"
  | "versions"
  | "chat"
  | "aiActions"
  | "comments"
  | "samples"
  | "kv";

let dbPromise: Promise<IDBDatabase> | null = null;

export function isBrowser() {
  return typeof window !== "undefined" && typeof indexedDB !== "undefined";
}

export function openDb(): Promise<IDBDatabase> {
  if (!isBrowser()) return Promise.reject(new Error("IndexedDB unavailable (server render)"));
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;

      if (!db.objectStoreNames.contains("projects")) {
        db.createObjectStore("projects", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("blobs")) {
        db.createObjectStore("blobs");
      }
      for (const name of ["versions", "chat", "aiActions", "comments"] as const) {
        if (!db.objectStoreNames.contains(name)) {
          const s = db.createObjectStore(name, { keyPath: "id" });
          s.createIndex("projectId", "projectId", { unique: false });
        }
      }
      if (!db.objectStoreNames.contains("samples")) {
        const s = db.createObjectStore("samples", { keyPath: "id" });
        s.createIndex("category", "category", { unique: false });
      }
      if (!db.objectStoreNames.contains("kv")) {
        db.createObjectStore("kv");
      }
    };

    req.onsuccess = () => {
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
    req.onblocked = () => reject(new Error("IndexedDB upgrade blocked by another tab"));
  });

  return dbPromise;
}

function tx<T>(
  store: StoreName,
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error(`${store} request failed`));
        t.onabort = () => reject(t.error ?? new Error(`${store} transaction aborted`));
      }),
  );
}

export function dbGet<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
  return tx<T | undefined>(store, "readonly", (s) => s.get(key) as IDBRequest<T | undefined>);
}

export function dbGetAll<T>(store: StoreName): Promise<T[]> {
  return tx<T[]>(store, "readonly", (s) => s.getAll() as IDBRequest<T[]>);
}

export function dbGetAllByIndex<T>(
  store: StoreName,
  index: string,
  value: IDBValidKey,
): Promise<T[]> {
  return openDb().then(
    (db) =>
      new Promise<T[]>((resolve, reject) => {
        const t = db.transaction(store, "readonly");
        const req = t.objectStore(store).index(index).getAll(value) as IDBRequest<T[]>;
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error(`${store}.${index} query failed`));
      }),
  );
}

export function dbPut(store: StoreName, value: unknown, key?: IDBValidKey): Promise<IDBValidKey> {
  return tx<IDBValidKey>(store, "readwrite", (s) => s.put(value as any, key));
}

export function dbPutMany(store: StoreName, entries: { value: unknown; key?: IDBValidKey }[]) {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const t = db.transaction(store, "readwrite");
        const s = t.objectStore(store);
        for (const e of entries) s.put(e.value as any, e.key);
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error ?? new Error(`${store} bulk put failed`));
      }),
  );
}

export function dbDelete(store: StoreName, key: IDBValidKey): Promise<void> {
  return tx<undefined>(store, "readwrite", (s) => s.delete(key) as IDBRequest<undefined>).then(
    () => undefined,
  );
}

export function dbDeleteByIndex(
  store: StoreName,
  index: string,
  value: IDBValidKey,
): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const t = db.transaction(store, "readwrite");
        const req = t.objectStore(store).index(index).openCursor(value);
        req.onsuccess = () => {
          const cur = req.result;
          if (cur) {
            cur.delete();
            cur.continue();
          }
        };
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error ?? new Error(`${store} cascade delete failed`));
      }),
  );
}

export async function dbEstimate(): Promise<{ usage: number; quota: number } | null> {
  if (!isBrowser() || !navigator.storage?.estimate) return null;
  const e = await navigator.storage.estimate();
  return { usage: e.usage ?? 0, quota: e.quota ?? 0 };
}
