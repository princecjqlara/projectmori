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

async function fetchDeltas(key: string, options: SyncOptions, since: number) {
  const result = (await options.request(`sync/changes?since=${since}`)) as {
    changes: { sequence: number; entity_type: string; entity_id: string; operation: string; payload?: Record<string, unknown> | null }[];
    cursor: number;
    more: boolean;
    reset_required: boolean;
  };
  // The cursor only advances after the batch is in hand; a later failure re-fetches it.
  if (!result.reset_required) writeCursor(key, result.cursor);
  return result;
}

export async function hydrateSnapshot(options: SyncOptions): Promise<SyncResult> {
  const key = snapshotCacheKey(options.userId, options.tenantId);
  const cursor = readCursor(key);
  try {
    if (cursor > 0) {
      // Delta path: cheaper than a full snapshot for the 60s refresh loop.
      await fetchDeltas(key, options, cursor);
    }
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
