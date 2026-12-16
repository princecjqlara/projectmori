import { expect, it } from "vitest";
import { snapshotResponse } from "../src/server/snapshot-response";

it("streams large Unicode snapshots intact and revalidates only identical results", async () => {
  const url = "https://example.invalid/api/snapshot";
  const value = { contacts: [{ notes: "絵".repeat(1700000) }] };
  const response = snapshotResponse(value, new Request(url));
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual(value);
  const request = new Request(url, { headers: { "if-none-match": response.headers.get("etag")! } });
  expect(snapshotResponse(value, request).status).toBe(304);
  expect(snapshotResponse({ contacts: [] }, request).status).toBe(200);
});
