import { createHash } from "node:crypto";
import { z } from "zod";

export const bucketCount = 4096;
const uuid = z.uuid();

// Keep byte-for-byte parity with mori_private.contact_bucket_v1.
export function contactBucket(tenantId: string, contactId: string) {
  const bytes = [tenantId, contactId].map(id =>
    Buffer.from(uuid.parse(id).replaceAll("-", ""), "hex"),
  );
  return createHash("sha256").update(bytes[0]).update(bytes[1]).digest().readUInt16BE() >>> 4;
}

export type BucketLoad = {
  bucket: number;
  owner: string;
  epoch: number;
  rows: number;
};

// Dry run only. Balance measured row counts, then bucket counts for future
// growth. Prefer the existing owner on ties to avoid unnecessary copies.
export function planContactShards(load: BucketLoad[], destinations: string[]) {
  const unique = new Set(destinations);
  if (!unique.size || unique.size !== destinations.length || unique.size > bucketCount ||
      destinations.some(id => !/^[a-z][a-z0-9_-]{0,62}$/.test(id)))
    throw new Error("Provide distinct shard names.");
  if (load.length !== bucketCount || new Set(load.map(b => b.bucket)).size !== bucketCount ||
    load.some(b => !Number.isInteger(b.bucket) || b.bucket < 0 || b.bucket >= bucketCount ||
      !Number.isSafeInteger(b.rows) || b.rows < 0 || !Number.isSafeInteger(b.epoch) || b.epoch < 1 ||
      !unique.has(b.owner)))
    throw new Error("Invalid or incomplete placement map.");
  const shards = [...unique].sort().map(id => ({ id, rows: 0, buckets: 0 }));
  const moves = [];
  for (const item of [...load].sort((a, b) => b.rows - a.rows || a.bucket - b.bucket)) {
    const target = shards.reduce((best, candidate) => {
      // Empty buckets carry future traffic. Distribute them even when one
      // existing contact outweighs every other bucket combined.
      const difference = item.rows === 0
        ? candidate.buckets - best.buckets
        : candidate.rows - best.rows || candidate.buckets - best.buckets;
      return difference < 0 || (difference === 0 && candidate.id === item.owner) ? candidate : best;
    });
    target.buckets++;
    target.rows += item.rows;
    if (item.owner !== target.id) moves.push({ ...item, target: target.id });
  }
  return { shards, moves };
}
