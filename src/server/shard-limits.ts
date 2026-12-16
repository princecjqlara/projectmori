// Supabase quotes decimal MB. Leave room for indexes, vacuum and concurrent writes.
export const quotaBytes = 500_000_000;
export const placementBytes = 400_000_000;
export const stopBytes = 450_000_000;

export class ShardUnavailable extends Error {
  constructor() {
    super("Workspace storage is unavailable. Contact the administrator.");
  }
}

export function capacity(bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new ShardUnavailable();
  return bytes >= stopBytes ? "writes paused" :
    bytes >= placementBytes ? "existing only" :
    bytes >= 350_000_000 ? "warning" : "healthy";
}

export function selectShard<T extends { id: string; bytes: number; tenants: number }>(sizes: T[]): T {
  const candidates = sizes.filter(item => {
    capacity(item.bytes);
    return item.bytes < placementBytes && Number.isSafeInteger(item.tenants) && item.tenants >= 0;
  });
  candidates.sort((a, b) => a.bytes - b.bytes || a.tenants - b.tenants || a.id.localeCompare(b.id));
  if (!candidates.length) throw new ShardUnavailable();
  return candidates[0];
}

export function shardConfig(primary: string | undefined, raw: string | undefined) {
  if (!raw?.trim()) return [];
  try {
    const config: unknown = JSON.parse(raw);
    if (!primary || !Array.isArray(config) || config.length > 7) throw new Error();
    const names = new Set(["primary"]);
    const urls = new Set([primary]);
    return config.map((entry): { id: string; url: string } => {
      const { id, url } = entry;
      if (typeof id !== "string" || !/^[a-z][a-z0-9_-]{0,30}$/.test(id) ||
          names.has(id) || typeof url !== "string" || urls.has(url)) throw new Error();
      const parsed = new URL(url);
      if (!/^postgres(ql)?:$/.test(parsed.protocol) || !parsed.hostname ||
          parsed.search || parsed.hash || parsed.port === "6543") throw new Error();
      names.add(id);
      urls.add(url);
      return { id, url };
    });
  } catch {
    // JSON and URL errors can contain credentials.
    throw new Error("Invalid MORI_SHARD_URLS configuration.");
  }
}
