import { describe, it, expect } from "vitest";
import { bucketCount, contactBucket, planContactShards } from "../src/server/contact-shards";

const tenant = "00112233-4455-4677-8899-aabbccddeeff";
const contact = "ffeeddcc-bbaa-4988-8766-554433221100";
const load = Array.from({ length: bucketCount }, (_, bucket) => ({
  bucket, owner: "primary", epoch: 1, rows: bucket % 17,
}));

describe("contact placement", () => {
  it("keeps a stable versioned UUID vector and includes the tenant", () => {
    expect(contactBucket(tenant, contact.toUpperCase())).toBe(3618);
    expect(contactBucket(contact, contact)).not.toBe(3618);
    expect(() => contactBucket("", contact)).toThrow();
  });
  it("keeps all rows on primary unless a second destination is proposed", () => {
    expect(planContactShards(load, ["primary"]).moves).toEqual([]);
  });
  it("balances empty buckets even with a single large conversation", () => {
    const sparse = load.map(b => ({ ...b, rows: b.bucket === 5 ? 100000 : 0 }));
    expect(planContactShards(sparse, ["primary", "second"]).shards).toEqual([
      { id: "primary", rows: 100000, buckets: 2048 },
      { id: "second", rows: 0, buckets: 2048 },
    ]);
  });
  it("plans deterministically across input ordering and conserves every bucket and row", () => {
    const plan = planContactShards(load, ["primary", "second", "third"]);
    expect(plan).toEqual(planContactShards([...load].reverse(), ["third", "primary", "second"]));
    expect(plan.shards.reduce((n, s) => n + s.buckets, 0)).toBe(bucketCount);
    expect(plan.shards.reduce((n, s) => n + s.rows, 0)).toBe(load.reduce((n, b) => n + b.rows, 0));
    const totals = plan.shards.map(s => s.rows);
    expect(Math.max(...totals) - Math.min(...totals)).toBeLessThanOrEqual(16);
    expect(new Set(plan.moves.map(m => m.bucket)).size).toBe(plan.moves.length);
  });
  it("rejects duplicate, invalid or incomplete maps", () => {
    expect(() => planContactShards([...load.slice(1), load[1]], ["primary"])).toThrow();
    expect(() => planContactShards(load.slice(1), ["primary"])).toThrow();
    expect(() => planContactShards(load, ["primary", "primary"])).toThrow();
    expect(() => planContactShards(load, ["second"])).toThrow();
  });
});
