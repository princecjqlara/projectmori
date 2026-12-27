import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST, HEAD } from "../src/app/api/cron/route";
import { POST as worker } from "../src/app/api/worker/route";
import { runWorkerJob } from "../src/server/worker";
import { sign } from "../src/server/crypto";
import { shards } from "../src/server/db";

vi.mock("../src/server/worker", () => ({ runWorkerJob: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/server/uploads", () => ({ removeAbandonedUploads: vi.fn() }));
const secret = "scheduler-test-fixture";
beforeEach(() => { vi.stubEnv("CRON_SECRET", secret); });
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });
const routes = [
  { method: "GET", path: "cron", handler: GET },
  { method: "POST", path: "cron", handler: POST },
  { method: "POST", path: "worker", handler: worker },
].map(({ method, path, handler }) => (query = "", authorization = "Bearer " + secret) =>
  handler(new Request("https://example.invalid/api/" + path + query, { method, headers: { authorization } })),
);

it("never dispatches with missing, invalid or unconfigured credentials", async () => {
  for (const invoke of routes) {
    expect((await invoke("", "")).status).toBe(401);
    expect((await invoke("?job=sync", "Bearer invalid")).status).toBe(401);
    expect((await invoke("?secret=" + secret, "")).status).toBe(401);
  }
  vi.stubEnv("CRON_SECRET", "");
  for (const invoke of routes) expect((await invoke()).status).toBe(401);
  expect(runWorkerJob).not.toHaveBeenCalled();
});
it("rejects unknown and duplicate jobs before invoking the worker", async () => {
  for (const invoke of routes) {
    expect((await invoke("?job=invalid")).status).toBe(400);
    expect((await invoke("?job=sync&job=recover")).status).toBe(400);
  }
  expect(HEAD().status).toBe(405);
  expect(runWorkerJob).not.toHaveBeenCalled();
});
it("accepts a signed database ticket only once for the due worker", async () => {
  const ticket = "ba7adc44-5702-4931-af01-a1fb46d70e05";
  const header = "MoriDue primary." + ticket + "." + sign(ticket, sign("mori:due:primary", secret));
  const query = vi.spyOn(shards[0].pool, "query")
    .mockImplementationOnce(async () => ({ rowCount: 1 }))
    .mockImplementationOnce(async () => ({ rowCount: 0 }));
  try {
    expect((await routes[0]("?job=due", header)).status).toBe(401);
    expect((await routes[2]("?job=recover", header)).status).toBe(401);
    expect((await routes[2]("?job=due", header.replace(ticket, ticket.replace("ba", "aa")))).status).toBe(401);
    expect(query).not.toHaveBeenCalled();
    expect((await routes[2]("?job=due", header)).status).toBe(200);
    expect((await routes[2]("?job=due", header)).status).toBe(401);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("expires_at>now()"), [ticket]);
    expect(runWorkerJob).toHaveBeenCalledTimes(1);
    expect(runWorkerJob).toHaveBeenCalledWith("due","primary");
  } finally { query.mockRestore(); }
});
it("dispatches one job per authorized request", async () => {
  for (const invoke of routes) {
    for (const job of ["recover", "webhooks", "touchpoints", "sync", "due"]) {
      expect((await invoke("?job=" + job)).status).toBe(200);
      expect(runWorkerJob).toHaveBeenLastCalledWith(job);
    }
    expect((await invoke()).status).toBe(200);
    expect(runWorkerJob).toHaveBeenLastCalledWith("webhooks");
  }
  expect(runWorkerJob).toHaveBeenCalledTimes(18);
});
