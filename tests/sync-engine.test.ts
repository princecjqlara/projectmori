import { beforeEach, expect, it, vi } from "vitest";
import { flushMutations, hydrateSnapshot } from "../src/lib/sync-engine";
import { clearCachedSnapshot, readCachedSnapshot, writeCachedSnapshot } from "../src/lib/client-cache";

vi.mock("../src/lib/client-cache", () => ({
  readCachedSnapshot: vi.fn(async () => ({ contacts: ["old"] })),
  writeCachedSnapshot: vi.fn(),
  clearCachedSnapshot: vi.fn(),
  snapshotCacheKey: (user: string, tenant: string) => user + ":" + tenant,
}));
const request = vi.fn();
const options = { request, tenantId: "workspace", userId: "actor" };
beforeEach(() => { vi.clearAllMocks(); request.mockReset(); });

it("evicts the denied workspace from offline storage", async () => {
  request.mockRejectedValueOnce(Object.assign(new Error("Access denied"), { status: 403 }));
  await expect(hydrateSnapshot(options)).rejects.toThrow("Access denied");
  expect(clearCachedSnapshot).toHaveBeenCalledWith("actor:workspace");
  expect(readCachedSnapshot).not.toHaveBeenCalled();
});

it("refreshes CRM data even when the ad feed did not change", async () => {
  const snapshot = { contacts: ["new"] };
  request.mockResolvedValueOnce(snapshot);
  expect(await hydrateSnapshot(options)).toEqual({ source: "server", snapshot });
  expect(request).toHaveBeenCalledWith("snapshot");
  expect(writeCachedSnapshot).toHaveBeenCalledWith("actor:workspace", snapshot);
});

it("only restores the per-user workspace cache on a network failure", async () => {
  request.mockRejectedValueOnce(new Error("Access denied"));
  await expect(hydrateSnapshot(options)).rejects.toThrow("Access denied");
  expect(readCachedSnapshot).not.toHaveBeenCalled();
  request.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  expect((await hydrateSnapshot(options)).source).toBe("cache");
  expect(readCachedSnapshot).toHaveBeenCalledWith("actor:workspace");
});

it("sends each queued edit in sequence and preserves every result", async () => {
  const queue = ["a", "b"].map(clientMutationId => ({
    clientMutationId, entityId: "contact", operation: "contact.update" as const,
    payload: { notes: clientMutationId },
  }));
  expect(await flushMutations(options, [])).toEqual([]);
  expect(request).not.toHaveBeenCalled();
  request.mockImplementation(async (_, init) => ({
    results: [{ clientMutationId: JSON.parse(init.body).clientMutationId, status: "completed" }],
  }));
  expect((await flushMutations(options, queue)).map(item => item.clientMutationId)).toEqual(["a", "b"]);
  expect(request).toHaveBeenCalledTimes(2);
});
