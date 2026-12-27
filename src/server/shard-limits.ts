// Supabase quotes decimal MB. Leave room for indexes, vacuum and concurrent writes.
export const quotaBytes = 500_000_000;
export const placementBytes = 400_000_000;
export const stopBytes = 450_000_000;

export class ShardUnavailable extends Error {
  constructor() {
    super("Workspace storage is unavailable. Contact the administrator.");
  }
}

export function limits(quota = quotaBytes, stop = Math.floor(quota * 0.9)) {
  if (!Number.isSafeInteger(quota) || quota < 1_000_000 ||
      !Number.isSafeInteger(stop) || stop < 1 || stop > Math.floor(quota * 0.9))
    throw new ShardUnavailable();
  return { quota, stop, place: Math.min(stop, Math.floor(quota * 0.8)), warn: Math.floor(quota * 0.7) };
}

export function capacity(bytes: number, quota = quotaBytes, stop?: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new ShardUnavailable();
  const bounds = limits(quota, stop);
  return bytes >= bounds.stop ? "writes paused" :
    bytes >= bounds.place ? "existing only" :
    bytes >= bounds.warn ? "warning" : "healthy";
}

// Two complete calendar days are the minimum for a trend. Falling or flat
// usage, and databases without history, cannot produce a useful estimate.
export function growthForecast(bytes: number, stop: number, earliest?: { bytes: number; days: number }) {
  if (!earliest || earliest.days < 2 || !Number.isFinite(earliest.days)) return null;
  const daily = (bytes - earliest.bytes) / earliest.days;
  if (!Number.isFinite(daily) || daily <= 0) return null;
  return { daily: Math.round(daily), days: Math.max(0, Math.floor((stop - bytes) / daily)) };
}

export function selectShard<T extends {
  id: string; bytes: number; tenants: number; quota?: number; stop?: number; accept_new?: boolean
}>(sizes: T[]): T {
  const candidates = sizes.filter(item => {
    const state = capacity(item.bytes, item.quota, item.stop);
    return item.accept_new !== false && (state === "healthy" || state === "warning") &&
      Number.isSafeInteger(item.tenants) && item.tenants >= 0;
  });
  candidates.sort((a, b) => a.bytes / (a.quota ?? quotaBytes) - b.bytes / (b.quota ?? quotaBytes)
    || a.tenants - b.tenants || a.id.localeCompare(b.id));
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
