import type { Snapshot } from "./types";

const DB_NAME = "mori-client-cache";
const STORE_NAME = "snapshots";
const VERSION = 1;

type CachedSnapshot = { key: string; snapshot: Snapshot; savedAt: number };

function storageKey(key: string) {
  return `mori:snapshot:${key}`;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB unavailable"));
    const request = indexedDB.open(DB_NAME, VERSION);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not open cache"));
  });
}

export async function readCachedSnapshot(key: string): Promise<Snapshot | null> {
  if (typeof window === "undefined") return null;
  try {
    const db = await openDatabase();
    const value = await new Promise<CachedSnapshot | undefined>((resolve, reject) => {
      const request = db.transaction(STORE_NAME).objectStore(STORE_NAME).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    if (value) return value.snapshot;
  } catch { /* Fall through to localStorage for private browsing and older browsers. */ }
  try {
    const value = window.localStorage.getItem(storageKey(key));
    return value ? (JSON.parse(value) as CachedSnapshot).snapshot : null;
  } catch { return null; }
}

export async function writeCachedSnapshot(key: string, snapshot: Snapshot): Promise<void> {
  if (typeof window === "undefined") return;
  const value: CachedSnapshot = { key, snapshot, savedAt: Date.now() };
  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const request = db.transaction(STORE_NAME, "readwrite").objectStore(STORE_NAME).put(value);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
    db.close();
    return;
  } catch { /* Use localStorage when IndexedDB is unavailable. */ }
  try { window.localStorage.setItem(storageKey(key), JSON.stringify(value)); } catch { /* Cache is optional. */ }
}

export function snapshotCacheKey(userId: string, tenantId: string) {
  return `${userId}:${tenantId}`;
}
