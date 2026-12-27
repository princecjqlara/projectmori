import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decrypt } from "@/server/crypto";
import { POST } from "@/app/api/privacy-requests/route";
const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/server/db", () => ({ transaction: (fn: (db: unknown) => unknown) => fn({ query }) }));

const origin = "https://moriworkspace.vercel.app";
const body = { topic: "Delete my Facebook data", email: "person@example.org", details: "My Page" };
function submit(input = body, source = origin) {
  return POST(new Request(origin + "/api/privacy-requests", {
    method: "POST", body: JSON.stringify(input),
    headers: { "Content-Type": "application/json", Origin: source, "x-real-ip": "192.0.2.1" },
  }));
}
beforeEach(() => {
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", "b3".repeat(32));
  query.mockReset();
});
afterEach(() => { vi.unstubAllEnvs(); });

it("accepts requests without a login and returns only a reference", async () => {
  query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [{ exceeded: false }] })
    .mockResolvedValueOnce({ rows: [{ reference: "receipt" }] });
  const response = await submit();
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ reference: "receipt" });
  expect(query.mock.calls[2][0]).toContain("insert into mori_private.privacy_requests");
  expect(JSON.parse(decrypt(query.mock.calls[2][1][1]))).toEqual(body);
  expect(JSON.stringify(query.mock.calls)).not.toMatch(/192\.0\.2\.1|person@example|My Page|delete from/i);
});
it("rejects invalid submissions before writing", async () => {
  expect((await submit(body, "https://other.example")).status).toBe(403);
  expect((await submit({ ...body, details: " " })).status).toBe(400);
  expect((await submit({ ...body, email: "invalid" })).status).toBe(400);
  expect((await submit({ ...body, topic: "unknown" })).status).toBe(400);
  expect((await submit({ ...body, details: "a".repeat(9000) })).status).toBe(413);
  expect(query).not.toHaveBeenCalled();
});
it("does not report receipt on throttling or database failure", async () => {
  query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [{ exceeded: true }] });
  expect((await submit()).status).toBe(429);
  expect(query).toHaveBeenCalledTimes(2);
  query.mockRejectedValueOnce(new Error("private error"));
  const failure = await submit();
  expect(failure.status).toBe(503);
  expect(await failure.json()).toEqual({ received: false });
});
