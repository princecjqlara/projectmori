import type { Snapshot } from "./types";
import { readCachedSnapshot, snapshotCacheKey, writeCachedSnapshot } from "./client-cache";

export type SyncResult = { snapshot: Snapshot | null; source: "server" | "cache" | "none" };

type SyncOptions = { userId: string; tenantId: string; request: (path: string, options?: RequestInit) => Promise<unknown> };

const CURSOR_KEY = "mori:sync-cursor:";

function cursorStorageKey(key: string) {
  return `${CURSOR_KEY}${key}`;
}

function readCursor(key: string): number {
  if (typeof window === "undefined") return 0;
  try {
    return Number(window.localStorage.getItem(cursorStorageKey(key)) || 0) || 0;
  } catch {
    return 0;
  }
}

function writeCursor(key: string, cursor: number) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(cursorStorageKey(key), String(cursor));
  } catch { /* Cursor persistence is optional. */ }
}

export async function hydrateSnapshot(options: SyncOptions): Promise<SyncResult> {
  const key = snapshotCacheKey(options.userId, options.tenantId);
  const cursor = readCursor(key);
  try {
    // Known cursor: one delta request serves the refresh; the full snapshot is
    // only re-fetched when the server says the log no longer covers the cursor.
    const result = (await options.request(`sync/changes?since=${cursor}`)) as {
      changes: { sequence: number; entity_type: string; entity_id: string; operation: string; payload?: Record<string, unknown> | null }[];
      cursor: number;
      more: boolean;
      reset_required: boolean;
    };
    if (!result.reset_required) {
      writeCursor(key, result.cursor);
      if (result.changes.length === 0) {
        const cached = await readCachedSnapshot(key);
        if (cached) return { snapshot: cached, source: "cache" };
      }
      return { snapshot: await readCachedSnapshot(key), source: "cache" };
    }
    writeCursor(key, 0);
    const snapshot = (await options.request("snapshot")) as Snapshot;
    await writeCachedSnapshot(key, snapshot);
    return { snapshot, source: "server" };
  } catch {
    // First load (no cursor yet) or the delta path failed: take the full snapshot.
    try {
      const snapshot = (await options.request("snapshot")) as Snapshot;
      await writeCachedSnapshot(key, snapshot);
      return { snapshot, source: "server" };
    } catch {
      const snapshot = await readCachedSnapshot(key);
      return { snapshot, source: snapshot ? "cache" : "none" };
    }
  }
}

export async function syncSnapshot(options: SyncOptions): Promise<SyncResult> {
  return hydrateSnapshot(options);
}

export type QueuedMutation = {
  clientMutationId: string;
  operation: "contact.update";
  entityId: string;
  baseVersion?: string;
  payload: Record<string, unknown>;
};

export type MutationOutcome = {
  clientMutationId: string;
  status: "completed" | "conflict" | "rejected";
  error?: string;
  row?: unknown;
};

export function randomMutationId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export async function flushMutations(options: SyncOptions, mutations: QueuedMutation[]): Promise<MutationOutcome[]> {
  const result = (await options.request("sync/mutations", {
    method: "POST",
    body: JSON.stringify(mutations[0]),
  })) as { results: MutationOutcome[] };
  return result.results;
}
