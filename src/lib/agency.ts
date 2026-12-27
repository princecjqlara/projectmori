import { DateTime } from "luxon";
import { z } from "zod";
import { businessProfileSchema } from "./business";
import type { Employee } from "@/server/agency-access";
import type { Member, Resource, Role } from "./types";

const text = (max = 200) => z.string().trim().max(max).default("");
export const onboardingSchema = z.strictObject({
  representative: text(100), email: z.union([z.email().max(254),z.literal("")]).default(""),
  phone: text(50), industry: text(), links: text(1500), volume: text(), challenges: text(2000),
  profile: businessProfileSchema.transform(profile => ({...profile, approved: false})),
  policies: text(4000), faq: text(8000), botName: text(100),
  language: text(), tone: text(), greeting: text(1000), questions: text(2000),
  handoff: text(1000), followup: text(1000),
  postAnswers: z.array(z.strictObject({
    question: z.string().trim().min(1).max(500),
    answer: z.string().trim().min(1).max(4000),
    posted: z.iso.datetime().optional(),
  })).max(50).default([]),
});
export type Onboarding = z.output<typeof onboardingSchema>;
export type Subscription = {
  plan: string;
  currency: string;
  amount_minor: number;
  allowance: number | null;
  cost_limit_usd?: number | null;
  state: "trial" | "active" | "paused" | "cancelled" | "pending";
  started_at: string;
  period_start: string;
  period_end: string;
  grace_days: number;
};
export type Lead = {
  id: string;
  name: string;
  phase: string;
  representative: string | null;
  email: string | null;
  phone: string | null;
  archived_at: string | null;
  subscription: Subscription | null;
};
export type AgencyView = {
  employee: Employee | null;
  leads: Lead[];
  employees: Employee[];
  current: null | {
    id: string;
    name: string;
    role: Role;
    currency: string;
    timezone: string;
    details: Onboarding;
    revision: number;
    submitted_at: string | null;
    members: Member[];
    resources: Resource[];
    subscription: Subscription | null;
    payments: {amount_minor:number; currency:string; reference:string; paid_at:string; period_start:string}[];
    usage: {day:string;provider:string;model:string;page:string;purpose:string;calls:number;input:number|null;output:number|null;cost:number|null;unpriced:number;unmetered:number}[];
    usageStart: string;
    usageEnd: string;
  };
};

export const roleLabels = {head:"Head",admin:"Team Leader",member:"Staff",client:"Client"};
export function canManageEmployee(actor: Employee, subject: Employee) {
  return actor.org_id === subject.org_id && actor.user_id !== subject.user_id &&
    subject.role !== "head" && (actor.role === "head" ||
      (actor.role === "admin" && subject.role === "member" && subject.leader_id === actor.user_id));
}
export function canInviteEmployee(actor: Employee, role: Employee["role"]) {
  return actor.role === "head" ? role !== "head" : actor.role === "admin" && role === "member";
}
export function subscriptionStatus(sub: Subscription, now = Date.now()) {
  if (sub.state !== "active" && sub.state !== "trial") return sub.state;
  if (now < Date.parse(sub.period_start)) return "scheduled";
  const end = Date.parse(sub.period_end);
  if (now < end) return sub.state;
  return now < end + sub.grace_days * 86400000 ? "grace" : "expired";
}
export function monthlyPeriod(date: string, zone: string) {
  const start = DateTime.fromISO(date,{zone}).startOf("day");
  if (!start.isValid) throw new Error("Invalid subscription date or time zone.");
  return {start:start.toUTC().toISO()!,end:start.plus({months:1}).toUTC().toISO()!};
}

export function estimatedMargin(collectedMinor:number, costsUSD:number, rate:number, infrastructure:number) {
  return collectedMinor / 100 - costsUSD * rate - infrastructure;
}
