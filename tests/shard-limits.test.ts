import { expect, it } from "vitest";
import { capacity, growthForecast, selectShard, shardConfig, ShardUnavailable } from "../src/server/shard-limits";

it("reports a growth estimate only with positive multi-day history", () => {
  expect(growthForecast(200,450)).toBeNull();
  expect(growthForecast(200,450,{bytes:100,days:1})).toBeNull();
  expect(growthForecast(200,450,{bytes:200,days:5})).toBeNull();
  expect(growthForecast(200,450,{bytes:100,days:5})).toEqual({daily:20,days:12});
});

it("uses decimal MB and stops well before the Supabase quota", () => {
  expect(capacity(349_999_999)).toBe("healthy");
  expect(capacity(350_000_000)).toBe("warning");
  expect(capacity(400_000_000)).toBe("existing only");
  expect(capacity(449_999_999)).toBe("existing only");
  expect(capacity(450_000_000)).toBe("writes paused");
  for (const invalid of [NaN, Infinity, -1, 0.5]) expect(() => capacity(invalid)).toThrow();
});

it("routes by physical size and fails closed without room", () => {
  const a = { id: "primary", bytes: 400_000_000, tenants: 1 };
  const b = { id: "west", bytes: 399_999_999, tenants: 100 };
  expect(selectShard([a, b])).toBe(b);
  expect(selectShard([b, { ...a, bytes: 100 }]).id).toBe("primary");
  expect(() => selectShard([a])).toThrow(ShardUnavailable);
  expect(() => selectShard([])).toThrow(ShardUnavailable);
});

it("uses each shard's quota, custom stop and placement setting", () => {
  const base = { id:"small", bytes:250_000_000, tenants:4 };
  const larger = { id:"large", bytes:600_000_000, tenants:6, quota:2_000_000_000 };
  expect(selectShard([base,larger])).toBe(larger);
  expect(selectShard([base,{...larger,accept_new:false}])).toBe(base);
  expect(capacity(700_000_000,1_000_000_000)).toBe("warning");
  expect(capacity(810_000_000,1_000_000_000)).toBe("existing only");
  expect(capacity(700_000_000,1_000_000_000,650_000_000)).toBe("writes paused");
  expect(() => capacity(1,1_000_000_000,1_000_000_000)).toThrow(ShardUnavailable);
});

it("rejects unsafe endpoints, duplicates and invalid JSON without leaking credentials", () => {
  const url = "postgresql://postgres:private@db.example.org/postgres";
  const entry = { id: "west", url };
  expect(shardConfig(url, undefined)).toEqual([]);
  expect(shardConfig("primary", JSON.stringify([entry]))).toEqual([entry]);
  const invalid = [entry, [entry, entry], [{ ...entry, id: "primary" }],
    [entry, { ...entry, id: "east" }], [{ ...entry, url: url + "?sslmode=disable" }]];
  for (const raw of [...invalid.map(item => JSON.stringify(item)), url])
    expect(() => shardConfig("primary", raw)).toThrow(/^Invalid MORI_SHARD_URLS configuration\.$/);
  expect(() => shardConfig(url, JSON.stringify([entry]))).toThrow();
});
