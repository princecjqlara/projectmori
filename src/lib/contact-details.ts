import { z } from "zod";
import type { Contact } from "./types";

export const contactDetailsSchema = z.strictObject({
  name: z.string().trim().min(1).max(150).optional(),
  email: z.email().max(254).nullable().optional(),
  phone: z.string().trim().min(1).max(40).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  birthday: z.iso.date().nullable().optional(),
  interests: z.string().trim().max(1000).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(25).optional(),
  custom_fields: z.record(z.string().trim().min(1).max(80), z.string().max(500))
    .refine(fields => Object.keys(fields).length <= 25, "Use up to 25 custom fields.").optional(),
});

// Keep Meta's expiring metadata separate from the customer's own name and manual edits.
export function contactDisplayName(c: Pick<Contact,"id"|"source"|"name"|"messenger_name">) {
  if (c.source !== "messenger" || (c.name.trim() && c.name !== "Messenger contact")) return c.name;
  return c.messenger_name?.trim() || `Messenger user · ${c.id.slice(0, 6).toUpperCase()}`;
}

export function profileFields(profile: unknown) {
  const fields = z.object({
    name: z.string().optional(), first_name: z.string().optional(), last_name: z.string().optional(),
    profile_pic: z.string().optional(),
  }).safeParse(profile);
  if (!fields.success) return null;
  const {name, first_name, last_name, profile_pic} = fields.data;
  const fullName = (name?.trim() || [first_name,last_name].filter(Boolean).join(" ").trim()).slice(0,150);
  const url = profile_pic && URL.canParse(profile_pic) ? new URL(profile_pic) : null;
  const pic = url && url.protocol === "https:" && /(^|\.)(fbcdn\.net|facebook\.com|fbsbx\.com)$/i.test(url.hostname)
    ? url.href : null;
  return fullName || pic ? {name: fullName || null, pic} : null;
}

export function contactFirstName(c: Pick<Contact,"name"|"messenger_name">) {
  const name = c.name === "Messenger contact" || !c.name.trim() ? c.messenger_name : c.name;
  return name?.trim().split(/\s+/)[0] || "there";
}
