import { afterEach, expect, it, vi } from "vitest";
import { answerKnowledge } from "../src/server/knowledge";
import { decide } from "../src/server/jev";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

function unavailable(status: number) {
  vi.stubEnv("JEV_PROVIDER", "openrouter");
  vi.stubEnv("JEV_API_URL", "");
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.stubEnv("EMBEDDING_API_KEY", "");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("private provider details", { status })));
}

it.each([401, 402, 403, 429, 503])("reports HTTP %i without exposing provider details or retrying", async status => {
  unavailable(status);
  await expect(decide({}, { ready: { type: "noul", instructions: "Ready?" } }))
    .rejects.toThrow(new RegExp("^JEV_HTTP_" + status + "$"));
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("uses only a single exact approved FAQ without credits", async () => {
  unavailable(402);
  const faqs = [{ question: "Do you deliver?", answer: "Yes." }];
  const db = { query: vi.fn().mockImplementation(async (sql: string) =>
    ({ rows: sql.includes("mori_faqs") ? faqs : [] })) };
  expect((await answerKnowledge(db, "t", " Do YOU  deliver? ")).answer).toBe("Yes.");
  expect((await answerKnowledge(db, "t", "deliver")).answer).toBeNull();
  faqs.push({ question: "Do you deliver?", answer: "No." });
  expect((await answerKnowledge(db, "t", "Do you deliver?")).answer).toBeNull();
});
