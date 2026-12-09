import type { Snapshot } from "./types";
import { readCachedSnapshot, snapshotCacheKey, writeCachedSnapshot } from "./client-cache";

export type SyncResult = { snapshot: Snapshot | null; source: "server" | "cache" | "none" };

type SyncOptions = { userId: string; tenantId: string; request: (path: string, options?: RequestInit) => Promise<unknown> };

export async function hydrateSnapshot(options: SyncOptions): Promise<SyncResult> {
  const key = snapshotCacheKey(options.userId, options.tenantId);
  try {
    const snapshot = (await options.request("snapshot")) as Snapshot;
    await writeCachedSnapshot(key, snapshot);
    return { snapshot, source: "server" };
  } catch {
    const snapshot = await readCachedSnapshot(key);
    return { snapshot, source: snapshot ? "cache" : "none" };
  }
}

export async function syncSnapshot(options: SyncOptions): Promise<SyncResult> {
  return hydrateSnapshot(options);
}
