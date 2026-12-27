import type { Snapshot } from "./types";
import { clearCachedSnapshot, readCachedSnapshot, snapshotCacheKey, writeCachedSnapshot } from "./client-cache";

export type SyncResult = { snapshot: Snapshot | null; source: "server" | "cache" | "none" };

type SyncOptions = { requireLiveAccess?: boolean; userId: string; tenantId: string; request: (path: string, options?: RequestInit) => Promise<unknown> };

// The ad change log cannot establish freshness of CRM data or Page access.
export async function hydrateSnapshot(options: SyncOptions): Promise<SyncResult> {
  const key = snapshotCacheKey(options.userId, options.tenantId);
  // A previously downloaded snapshot cannot prove that Page grants still exist.
  if (options.requireLiveAccess) {
    await clearCachedSnapshot(key);
    return { snapshot: (await options.request("snapshot")) as Snapshot, source:"server" };
  }
  try {
    const snapshot = (await options.request("snapshot")) as Snapshot;
    await writeCachedSnapshot(key, snapshot);
    return { snapshot, source: "server" };
  } catch (error) {
    // A server denial or validation failure must never restore an old workspace.
    if (!(error instanceof TypeError)) {
      if (error instanceof Error && "status" in error && [401, 403, 404].includes(Number(error.status)))
        await clearCachedSnapshot(key);
      throw error;
    }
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
  const outcomes: MutationOutcome[] = [];
  for (const mutation of mutations) {
    const result = (await options.request("sync/mutations", {
      method: "POST",
      body: JSON.stringify(mutation),
    })) as { results: MutationOutcome[] };
    outcomes.push(...result.results);
  }
  return outcomes;
}
