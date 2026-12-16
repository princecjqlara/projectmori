import { z } from "zod";

export const maxOfferings = 30;
const text = (max: number) => z.string().trim().max(max).default("");
const offering = z.strictObject({
  name: z.string().trim().min(1, "Give each item a name.").max(100),
  pricing: z.enum(["fixed", "from", "quote"]),
  price_minor: z.int().positive().max(100_000_000_000).nullable(),
  details: text(250),
}).refine(item => (item.pricing === "quote") === (item.price_minor === null),
  "Enter a price for fixed and starting rates only.");

export const businessProfileSchema = z.strictObject({
  description: text(500),
  location: text(200),
  hours: text(160),
  contact: text(200),
  payments: text(250),
  fulfillment: text(500),
  offerings: z.array(offering).max(maxOfferings).default([]),
  approved: z.boolean().default(false),
}).refine(profile => {
  const names = profile.offerings.map(item => item.name.toLowerCase().replace(/\s+/g, " "));
  return new Set(names).size === names.length;
}, "Give each product or service a different name.");

export type BusinessProfile = z.infer<typeof businessProfileSchema>;
export type Offering = BusinessProfile["offerings"][number];

export function priceLabel(item: Offering, currency: string) {
  if (item.price_minor === null) return "Price on request";
  const price = (item.price_minor / 100).toLocaleString("en-PH", {
    minimumFractionDigits: item.price_minor % 100 ? 2 : 0, maximumFractionDigits: 2,
  });
  return `${item.pricing === "from" ? "From " : ""}${currency} ${price}`;
}

// Preview and knowledge search use the same wording. No copied FAQs to go stale.
export function businessAnswers(profile: BusinessProfile, currency: string) {
  return [
    { question: "What do you offer?", answer: profile.description },
    { question: "Where are you located?", answer: profile.location },
    { question: "What are your opening hours?", answer: profile.hours },
    { question: "How can I contact you?", answer: profile.contact },
    { question: "What payment methods do you accept?", answer: profile.payments },
    { question: "How do I order or book?", answer: profile.fulfillment },
    ...profile.offerings.map(item => ({
      question: `How much is ${item.name}?`,
      answer: [`${item.name} — ${priceLabel(item, currency)}`, item.details].filter(Boolean).join("\n"),
    })),
  ].filter(entry => entry.answer);
}
