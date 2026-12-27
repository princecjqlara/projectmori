import { z } from "zod";
import { businessProfileSchema, businessAnswers } from "./business";
import { DEFAULT_FOLLOWUPS } from "./domain";
import type { Onboarding } from "./agency";
import type { Tenant } from "./types";

const text = (max: number) => z.string().trim().max(max).default("");
const field = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,49}$/),
  label: z.string().trim().min(1).max(500),
  required: z.boolean(),
  type: z.enum(["text","number","email","phone","choice"]),
  options: z.array(z.string().min(1).max(200)).max(30).optional(),
  qualify: z.array(z.string().max(200)).max(30).optional(),
}).refine(f => f.type !== "choice" || !!f.options?.length, "A choice needs options.");

export const studioSchema = z.strictObject({
  name: z.string().trim().min(1).max(255),
  language: text(200),
  tone: text(200),
  greeting: text(1000),
  handoff: text(1000),
  fields: z.array(field).max(20).refine(
    rows => new Set(rows.map(row => row.key)).size === rows.length, "Use unique field keys."),
  followups: z.array(z.string().trim().min(1).max(2000)).max(7),
  autofill: z.boolean(),
  profile: businessProfileSchema.nullable().default(null),
  answers: z.array(z.strictObject({
    question: z.string().trim().min(1).max(1000),
    answer: z.string().trim().min(1).max(10000),
    faqId: z.uuid().optional(),
    source: z.string().max(2000).optional(),
    posted: z.string().max(64).optional(),
  })).max(100),
  documents: z.array(z.uuid()).max(1000),
});
export type BotConfig = z.output<typeof studioSchema>;
export type PageTenant = Tenant & { studio?: BotConfig };

export function defaultDraft(tenant: Tenant, name: string): BotConfig {
  return studioSchema.parse({
    name, fields: tenant.intake_fields,
    followups: tenant.followup_templates.length ? tenant.followup_templates : DEFAULT_FOLLOWUPS,
    autofill: tenant.autofill_enabled !== false,
    answers: [], documents: [],
  });
}

export function importOnboarding(config: BotConfig, details: Onboarding, currency: string): BotConfig {
  const fields = details.questions.split(/\r?\n/).filter(q => q.trim()).slice(0,20)
    .map((q,i) => ({ key: "onboarding_" + (i+1), type: "text" as const, label: q.trim().slice(0,500), required:true }));
  const answers = businessAnswers(details.profile,currency);
  if (details.policies) answers.push({question:"What are your business policies?",answer:details.policies});
  if (details.faq) answers.push({question:"What are your frequently asked questions?",answer:details.faq});
  return {
    ...config, name: details.botName || config.name,
    language: details.language, tone: details.tone, greeting: details.greeting, handoff: details.handoff,
    fields: fields.length ? fields : config.fields,
    followups: details.followup ? [details.followup] : config.followups,
    profile: null,
    answers: [
      ...answers,
      ...(details.postAnswers ?? []).map(row=>({...row, source:"Onboarding · Facebook export"})),
      ...config.answers.filter(a => !answers.some(b => b.question === a.question) &&
        !details.postAnswers?.some(b=>b.question===a.question)),
    ],
  };
}
export function greeting(config: BotConfig) {
  if (config.greeting) return config.greeting;
  const casual = /friendly|casual|warm/i.test(config.tone);
  if (/filipino|tagalog|taglish/i.test(config.language))
    return (casual ? "Kumusta!" : "Magandang araw po.") + " Ako si " + config.name + ", ang automated assistant. Maaari kayong humiling ng kausap na tao anumang oras.";
  return (casual ? "Hi!" : "Hello.") + " I'm " + config.name + ", the automated assistant. You can ask for a human anytime.";
}

export function configurePage(tenant: Tenant, config: BotConfig | null, enabled: boolean): PageTenant {
  return {
    ...tenant, studio:config ?? undefined,
    bot_enabled: !!config && enabled, autofill_enabled: !!config && enabled && config.autofill,
    business_profile:config?.profile ?? null,
    intake_fields:config?.fields ?? [], followup_templates:config?.followups ?? [],
  };
}
export type Post = {post_id:string;message:string;permalink:string | null;posted_at:string | null};
export function exportedPosts(raw:string): Post[] {
  const value = JSON.parse(raw);
  const items = z.array(z.object({
    id:z.string().optional(),message:z.string().optional(),
    created_time:z.string().optional(), timestamp:z.number().optional(),
    data:z.array(z.object({post:z.string().optional()})).optional(),
  })).max(1000).parse(Array.isArray(value) ? value : value?.data);
  return items.flatMap((item,i)=>{
    const message = (item.message || item.data?.find(d=>d.post)?.post || "").trim();
    const date = new Date(item.timestamp ? item.timestamp*1000 : item.created_time || "");
    return message ? [{post_id:"export-"+i+"-"+(item.id || ""), message:message.slice(0,10000),
      permalink:null, posted_at:Number.isFinite(+date) ? date.toISOString() : null}] : [];
  });
}
export function analyzePost(post: Post) {
  const body = post.message.trim();
  const prices = [...new Set(body.match(/(?:₱|PHP\s*|P(?=\d)|USD\s*|\$)\s*\d[\d,]*(?:\.\d{1,2})?/gi) || [])];
  const categories: [RegExp,string,string][] = [
    [/\b(promo|sale|discount|until|expires?|limited time)\b/i,"Promotion","Which promotions are available?"],
    [/\b(ship(ping)?|delivery|pickup|courier)\b/i,"Delivery","How does delivery work?"],
    [/\b(booking|appointments?|reserve|reservation)\b/i,"Booking","How do I book?"],
    [/\b(open|operating hours|closed|schedule)\b/i,"Hours","When are you open?"],
    [/\b(payment|gcash|cash|deposit)\b/i,"Payment","How can I pay?"],
    [/\b(address|location|branch|located)\b/i,"Location","Where are you located?"],
  ];
  const match = categories.find(([re]) => re.test(body));
  const title = body.split(/\r?\n/)[0].replace(/(?:₱|PHP\s*|P(?=\d)|USD\s*|\$)\s*\d[\d,.]*/gi,"").trim().slice(0,72);
  return {
    category: match?.[1] ?? (prices.length ? "Price" : "Business update"),
    question: match?.[2] ?? (prices.length ? "How much is " : "Can you tell me about ") + (title || "this offer") + "?",
    prices, promotion:match?.[1] === "Promotion",
  };
}
