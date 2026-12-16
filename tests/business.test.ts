import { afterEach, expect, it, vi } from "vitest";
import { businessProfileSchema, businessAnswers, priceLabel } from "../src/lib/business";
import { answerKnowledge } from "../src/server/knowledge";

const item = { name: "Studio session", pricing: "fixed", price_minor: 123456, details: "Per hour" } as const;
const parse = (offerings: unknown[]) => businessProfileSchema.parse({ offerings });
afterEach(() => vi.unstubAllEnvs());

it("defaults to team-only and formats rates with the workspace currency", () => {
  const profile = parse([item]);
  expect(profile.approved).toBe(false);
  expect(businessAnswers(profile, "PHP")).toEqual([{
    question: "How much is Studio session?",
    answer: "Studio session — PHP 1,234.56\nPer hour",
  }]);
  expect(priceLabel({ ...item, pricing: "from", price_minor: 101 }, "USD")).toBe("From USD 1.01");
  expect(priceLabel({ ...item, pricing: "quote", price_minor: null }, "PHP")).toBe("Price on request");
});

it("rejects incomplete, oversized, ambiguous and inconsistent entries", () => {
  for (const change of [
    { name: " " }, { pricing: "quote" }, { pricing: "unknown" }, { price_minor: null },
    { price_minor: 0 }, { price_minor: -1 }, { price_minor: 0.01 }, { price_minor: 100_000_000_001 },
  ]) expect(() => parse([{ ...item, ...change }])).toThrow();
  expect(() => parse([item, { ...item, name: " studio   SESSION " }])).toThrow();
  expect(() => parse(Array.from({ length: 31 }, (_, i) => ({ ...item, name: String(i) })))).toThrow();
  expect(() => businessProfileSchema.parse({ approved: "false" })).toThrow();
});

it("only exposes current, approved answers to the owning workspace, including without AI", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", "");
  vi.stubEnv("JEV_API_KEY", "");
  vi.stubEnv("EMBEDDING_API_KEY", "");
  const db = { query: vi.fn().mockResolvedValue({ rows: [] }) };
  const tenant = { id: "a", currency: "PHP", business_profile: parse([item]) };
  const query = async (id: string) => (await answerKnowledge(db, id, "How much is Studio session?", tenant)).answer;
  expect(await query("a")).toBeNull();
  tenant.business_profile.approved = true;
  expect(await query("b")).toBeNull();
  expect(await query("a")).toContain("PHP 1,234.56");
  tenant.business_profile.offerings[0].price_minor = 999;
  expect(await query("a")).toContain("PHP 9.99");
  tenant.business_profile.offerings = [];
  expect(await query("a")).toBeNull();
});
