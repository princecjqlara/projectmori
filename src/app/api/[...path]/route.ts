import { NextResponse } from "next/server";
import { DateTime } from "luxon";
import { z } from "zod";
import { randomUUID, createHash } from "node:crypto";
import {
  api,
  apiError,
  getUser,
  withTenant,
  HttpError,
  type Context,
} from "@/server/auth";
import { listWorkspaces } from "@/server/workspace-shards";
import { currentPool, audit } from "@/server/db";
import { findEmployee } from "@/server/agency-access";
import { contactDisplayName, contactDetailsSchema } from "@/lib/contact-details";
import { contactStore } from "@/server/contact-store";
import { moneyMinor } from "@/lib/domain";
import { businessProfileSchema } from "@/lib/business";
import { snapshotResponse } from "@/server/snapshot-response";
import { prepareUpload, readUpload } from "@/server/uploads";
import { extractKnowledge, answerKnowledge } from "@/server/knowledge";
import { sendMessage } from "@/server/facebook";
import { planTouchpoints } from "@/server/bot";
import type { IntakeField } from "@/lib/types";
import { autofillContact } from "@/server/autofill";
import { isJevConfigured, jevConfiguration } from "@/server/jev";
import type { Contact } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ path: string[] }> };
const uuid = z.uuid();
const mediaSchema = z.object({
  url: z.url().max(2000),
  type: z.enum(["image", "video", "audio", "file"]),
});
function validMedia(url: string) {
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "res.cloudinary.com" ||
    !parsed.pathname.startsWith(`/${process.env.CLOUDINARY_CLOUD_NAME}/`)
  )
    throw new HttpError(
      400,
      "Upload the attachment to your Cloudinary library first.",
    );
}
async function contactFor(ctx: Context, id: string, lock = false): Promise<Contact> {
  const contact = await contactStore(ctx.db, ctx.tenant.id, id).read(lock);
  if (!contact)
    throw new HttpError(404, "Contact not found or not assigned to you.");
  return contact;
}
async function contactPage(ctx:Context,q:URLSearchParams) {
  const t=ctx.tenant.id;
  const after=q.get("after"), id=q.get("id");
  const {rows}=await ctx.db.query(`
    select c.*,coalesce(s.users,'{}') shared_with,coalesce(s.mine,'{}') shared_by_me
    from mori_contacts c left join lateral (
      select array_agg(user_id) users,array_agg(user_id) filter(where shared_by=$2) mine
      from mori_contact_shares where tenant_id=$1 and contact_id=c.id
    ) s on true where c.tenant_id=$1
      and ($3::uuid is null or (c.first_inquiry_at,c.id)<(select first_inquiry_at,id from mori_contacts where tenant_id=$1 and id=$3))
      and ($4::uuid is null or c.id=$4)
      and ($5='all' or c.stage=$5) and ($6='all' or c.page_id=$6)
      and ($7='all' or ($7='mine' and c.assigned_to=$2) or ($7='shared' and $2=any(s.users)))
      and ($8='' or strpos(lower(concat_ws(' ',c.name,c.messenger_name,c.phone,c.email,c.tags::text,left(c.id::text,6))),lower($8))>0)
      order by c.first_inquiry_at desc,c.id desc limit 51`,
      [t,ctx.userId,after?uuid.parse(after):null,id?uuid.parse(id):null,q.get("stage")||"all",q.get("page")||"all",
       q.get("owner")||"all",z.string().max(200).parse(q.get("q")??"")]);
  const contacts=rows.slice(0,50).map(c=>({...c,name:contactDisplayName(c)}));
  const ids=contacts.map(c=>c.id);
  const orders=(await ctx.db.query("select * from mori_orders where tenant_id=$1 and contact_id=any($2::uuid[]) order by created_at desc,id",[t,ids])).rows;
  const touchpoints=id?(await ctx.db.query("select * from mori_touchpoints where tenant_id=$1 and contact_id=$2 order by scheduled_at",[t,id])).rows:[];
  return {contacts,orders,touchpoints,next:rows.length>50?ids.at(-1):null};
}

async function snapshot(ctx: Context, mode = "full") {
  const t = ctx.tenant.id;
  if (ctx.role === "client") {
    const { id, name, role, timezone, currency, business_profile, intake_fields, followup_templates } = ctx.tenant;
    const { rows: resources } = await ctx.db.query(
      "select id,name,type,status from mori_resources where tenant_id=$1 and type='page' order by name", [t]);
    return {
      tenant: { id, name, role, timezone, currency, business_profile, intake_fields, followup_templates },
      resources, contacts: [], orders: [], ads: [], spend: [], members: [], documents: [],
      faqs: [], touchpoints: [], messages: [], audit: [], integrations: { facebook: !!resources.length },
    };
  }
  // The authenticated DB role applies RLS to every collection, including calendar totals.
  // Bounded collections: messages/spend are the fastest-growing tables, so the snapshot
  // takes a recent window and inbox views fetch older history per conversation.
  const metrics=["overview","reports","calendar","ads"].includes(mode);
  const queries = {
    contacts: metrics ?
      "select id,stage,name,source,source_ad_id,first_inquiry_at,messenger_name,profile_pic,bot_state,"+
      (mode==="reports"?"form_answers":"'{}'::jsonb as form_answers")+
      " from mori_contacts where tenant_id=$1 order by first_inquiry_at desc,id desc" :
      `select c.*, coalesce(s.users,'{}') shared_with,coalesce(s.mine,'{}') shared_by_me from mori_contacts c
       left join (select contact_id,array_agg(user_id) users,
         array_agg(user_id) filter(where shared_by=$2) mine from mori_contact_shares
         where tenant_id=$1 group by contact_id) s on s.contact_id=c.id
       where c.tenant_id=$1 order by c.first_inquiry_at desc,c.id`,
    orders:metrics ? "select id,contact_id,amount_minor,status,created_at,paid_at from mori_orders where tenant_id=$1 and status='paid'" :
      "select * from mori_orders where tenant_id=$1 order by created_at desc,id",
    ads: "select * from mori_ads where tenant_id=$1 order by name",
    spend:
      "select * from mori_spend where tenant_id=$1 and day>=(now() at time zone (select timezone from mori_tenants where id=$1))::date-90 order by day",
    resources:
      "select id,name,type,status,currency,timezone from mori_resources where tenant_id=$1 order by name",
    members:
      "select m.user_id,m.name,m.email,m.role,coalesce(array_agg(a.resource_id) filter (where a.resource_id is not null),'{}') as assignments from mori_memberships m left join mori_assignments a on a.tenant_id=m.tenant_id and a.user_id=m.user_id where m.tenant_id=$1 group by m.user_id,m.name,m.email,m.role order by m.name",
    documents:
      "select * from mori_documents where tenant_id=$1 order by created_at desc",
    faqs: "select * from mori_faqs where tenant_id=$1 order by question",
    touchpoints:
      "select * from mori_touchpoints where tenant_id=$1 and status in ('scheduled','sending','needs_human','blocked') order by scheduled_at",
    messages:
      "select * from (select m.* from mori_messages m where m.tenant_id=$1 order by m.sent_at desc,id desc limit 2000) recent order by sent_at,id",
    audit:
      "select id,action,details,created_at from mori_audit where tenant_id=$1 order by created_at desc limit 100",
  };
  const collections: Record<string, unknown[]> = {};
  // A transaction owns one connection; keep its queries sequential.
  for (const [key, sql] of Object.entries(queries)) {
    const needed = mode === "full" || key === "resources" ||
      (metrics && ["members","ads","spend","contacts","orders","touchpoints"].includes(key)) ||
      (["contacts","studio","knowledge","settings"].includes(mode) && key === "members") ||
      (["studio","knowledge"].includes(mode) && ["faqs","documents"].includes(key)) ||
      (mode === "settings" && key==="audit");
    collections[key] = needed ? (await ctx.db.query(sql, key==="contacts" && !metrics ? [t,ctx.userId] : [t])).rows : [];
  }
  collections.contacts = (collections.contacts as Contact[]).map(contact => ({
    ...contact, name: contactDisplayName(contact),
  }));
  const pages = (collections.resources as {type:string;id:string}[])
    .filter(resource => resource.type === "page").map(resource => resource.id);
  const profile = businessProfileSchema.safeParse(ctx.tenant.business_profile);
  return {
    tenant: { ...ctx.tenant, business_profile: profile.success ? profile.data : null },
    ...collections,
    mode,
    page_fields: await publishedFields(ctx, pages),
    integrations: {
      supabase: true,
      cloudinary: !!process.env.CLOUDINARY_API_SECRET,
      facebook: (collections.resources as { type: string }[]).some(
        (r) => r.type === "page",
      ),
      jev: isJevConfigured(),
      jev_provider: jevConfiguration().provider,
      jev_model: jevConfiguration().model,
      embeddings: !!process.env.EMBEDDING_API_KEY,
    },
  };
}

// Sync metadata is private. Keep these statements on the transaction connection
// so the contact write and replay record commit or roll back together.
async function syncMetadata(ctx: Context, sql: string, args: unknown[]) {
  await ctx.db.query("reset role");
  const result = await ctx.db.query(sql, args);
  await ctx.db.query("set local role authenticated");
  return result.rows;
}

// Call only with Page IDs from resources or contacts already filtered by RLS.
async function publishedFields(ctx: Context, pages: string[]): Promise<Record<string, IntakeField[]>> {
  if (!pages.length) return {};
  const rows = await syncMetadata(ctx,
    "select page_id, live->'fields' as fields from mori_private.page_bots where tenant_id=$1 and page_id=any($2::text[]) and jsonb_typeof(live->'fields')='array'",
    [ctx.tenant.id, pages],
  );
  return Object.fromEntries(rows.map(row => [row.page_id, row.fields]));
}

async function syncBootstrap(ctx: Context) {
  const cursor = ctx.role !== "head" ? 0 : (await syncMetadata(ctx,
    "select coalesce(max(sequence),0) as cursor from mori_sync_changes where tenant_id=$1",
    [ctx.tenant.id],
  ))[0].cursor;
  return { ...await snapshot(ctx), sync: { cursor, mode: "bootstrap" } };
}

async function syncChanges(ctx: Context, since: number) {
  // Assignments can change independently of this log. Members need a fresh RLS snapshot.
  const reset = { changes: [], cursor: 0, more: false, reset_required: true };
  if (ctx.role !== "head") return reset;
  const rows = await syncMetadata(ctx,
    `select sequence,entity_type,entity_id,operation,occurred_at,
       case when operation='delete' then null
            when entity_type='resource' then jsonb_build_object(
              'id',entity_id,'name',payload->'name','type',payload->'type',
              'status',payload->'status','currency',payload->'currency','timezone',payload->'timezone')
            else payload end as payload
     from mori_sync_changes where tenant_id=$1 and sequence >= $2
     order by sequence limit 502`,
    [ctx.tenant.id, since],
  );
  // A missing cursor may have aged out of the retention window.
  if (since && rows.shift()?.sequence !== since) return reset;
  const changes = rows.slice(0, 500);
  return { changes, cursor: changes.at(-1)?.sequence ?? since, more: rows.length > 500, reset_required: false };
}
type MutationEnvelope = {
  clientMutationId: string;
  operation: string;
  entityId: string;
  baseVersion?: string;
  payload: Record<string, unknown>;
};
const syncContactPayload = z
  .object({
    name: z.string().trim().min(1).max(150).optional(),
    notes: z.string().max(20000).optional(),
    timezone: z.string().max(100).nullable().optional(),
  })
  .strict();
async function applySyncMutation(ctx: Context, envelope: MutationEnvelope, contact: Contact) {
  if (envelope.operation !== "contact.update")
    throw new HttpError(400, "This change cannot be queued offline.");
  const body = syncContactPayload.parse(envelope.payload);
  // A stale base version means the server row moved on; never silently overwrite it.
  if (
    envelope.baseVersion &&
    String(contact.updated_at ?? "") !== envelope.baseVersion
  )
    throw new HttpError(409, "This contact changed on the server. Refresh and review.");
  const entries = Object.entries(body);
  if (!entries.length) return contact;
  await ctx.db.query(
    `update mori_contacts set ${entries.map(([k], i) => `${k}=$${i + 3}`).join(",")} where tenant_id=$1 and id=$2`,
    [ctx.tenant.id, contact.id, ...entries.map(([, v]) => v)],
  );
  await audit(ctx.db, ctx.tenant.id, ctx.userId, "contact.updated", {
    contact_id: contact.id,
    source: "offline_sync",
    fields: entries.map(([k]) => k),
  });
  return contactFor(ctx, contact.id);
}
async function syncMutation(ctx: Context, envelope: MutationEnvelope) {
  const { clientMutationId, operation } = envelope;
  // Serialize concurrent edits and verify current Page access even on replay.
  let contact: Contact;
  try {
    contact = await contactFor(ctx, envelope.entityId, true);
  } catch (error) {
    if (!(error instanceof HttpError || error instanceof z.ZodError)) throw error;
    return { results: [{ clientMutationId, status: "rejected", error: "Contact unavailable." }] };
  }
  const digest = createHash("sha256")
    .update(JSON.stringify([ctx.userId, contact.id, operation, clientMutationId]))
    .digest("hex");
  const key = `v1:${contactStore(ctx.db, ctx.tenant.id, contact.id).bucket}:${digest}`;
  const [prior] = await syncMetadata(ctx,
    `select idempotency_key=$2 as scoped,case when idempotency_key=$2 then response end as response
     from mori_sync_idempotency where tenant_id=$1 and idempotency_key in ($2,$3)
       and status='completed' and expires_at>now() order by scoped desc limit 1`,
    [ctx.tenant.id, key, clientMutationId],
  );
  // Old entries have no actor binding. Neither disclose them nor repeat the edit.
  if (prior && !prior.scoped)
    return { results: [{ clientMutationId, status: "conflict", error: "Refresh to review this earlier change." }] };
  if (prior) return { results: [{ clientMutationId, status: "completed", row: prior.response }] };

  let result;
  try {
    const row = await applySyncMutation(ctx, envelope, contact);
    result = { clientMutationId, status: "completed", row };
  } catch (error) {
    // Propagate database failures to roll back the whole transaction.
    if (!(error instanceof HttpError || error instanceof z.ZodError)) throw error;
    result = {
      clientMutationId,
      status: error instanceof HttpError && error.status === 409 ? "conflict" : "rejected",
      error: error instanceof HttpError ? error.message : "Invalid contact fields.",
    };
  }
  await syncMetadata(ctx,
    `insert into mori_sync_idempotency (tenant_id,idempotency_key,operation,status,response,expires_at)
     values ($1,$2,$3,$4,$5,now()+interval '7 days')
     on conflict (tenant_id,idempotency_key) do update set status=excluded.status,
       response=excluded.response,updated_at=now(),expires_at=excluded.expires_at`,
    [ctx.tenant.id, key, operation, result.row ? "completed" : "failed",
      JSON.stringify(result.row ?? { error: result.error })],
  );
  return { results: [result] };
}

export async function GET(request: Request, context: RouteContext) {
  const { path } = await context.params;
  if (path.length===1 && path[0]==="directory") return api(()=>withTenant(request, ctx=>contactPage(ctx,new URL(request.url).searchParams)));
  if (path.length===3 && path[0]==="contacts" && path[2]==="history") return api(()=>withTenant(request, async ctx=>{
    const contact=await contactFor(ctx,uuid.parse(path[1]));
    const before=new URL(request.url).searchParams.get("before");
    const {rows}=await ctx.db.query(
      "select m.* from mori_messages m where tenant_id=$1 and contact_id=$2 and ($3::uuid is null or (m.sent_at,m.id)<(select sent_at,id from mori_messages where tenant_id=$1 and contact_id=$2 and id=$3)) order by sent_at desc,id desc limit 51",
      [ctx.tenant.id,contact.id,before?uuid.parse(before):null]);
    return {messages:rows.slice(0,50).reverse(),more:rows.length>50};
  }));
  if (path.length === 1 && path[0] === "snapshot" ||
      path.length === 2 && path.join("/") === "sync/bootstrap") {
    try {
      // Authenticate and apply RLS before considering any client-side ETag.
      return await withTenant(request, async ctx=>{
        if (path[0]!=="snapshot") return snapshotResponse(await syncBootstrap(ctx),request);
        const mode=z.enum(["full","agency","pages","studio","contacts","knowledge","settings","overview","calendar","reports","ads"])
          .parse(new URL(request.url).searchParams.get("view") || "full");
        const [version]=await syncMetadata(ctx,
          "select revision,(now() at time zone $2)::date as day from mori_private.workspace_versions where tenant_id=$1",
          [ctx.tenant.id,ctx.tenant.timezone]);
        const tag=version && '"'+createHash("sha256").update(JSON.stringify([
          process.env.VERCEL_GIT_COMMIT_SHA,ctx.tenant.id,ctx.role,ctx.userId,mode,version
        ])).digest("base64url")+'"';
        if(tag && request.headers.get("if-none-match")?.replace(/^W\//,"")===tag)
          return snapshotResponse(null,request,tag);
        return snapshotResponse({...await snapshot(ctx,mode),revision:version?.revision,mode},request,tag);
      },["head","admin","member","client"]);
    } catch (error) {
      return apiError(error);
    }
  }
  return api(async () => {
    if (path.length !== (path[0] === "sync" ? 2 : 1))
      throw new HttpError(404, "Endpoint not found.");
    if (path[0] === "workspaces") {
      const user = await getUser(request);
      const accounts = await listWorkspaces(user.id);
      if (new URL(request.url).searchParams.has("directory")) {
        const employee = await findEmployee(user.id);
        return { accounts, employee: employee?.role ?? null };
      }
      return accounts;
    }
    if (path[0] === "sync" && path[1] === "changes")
      return withTenant(request, async (ctx) => {
        const since = z.coerce
          .number()
          .int()
          .nonnegative()
          .default(0)
          .parse(new URL(request.url).searchParams.get("since") ?? 0);
        return syncChanges(ctx, since);
      });
    throw new HttpError(404, "Endpoint not found.");
  });
}

export async function POST(request: Request, context: RouteContext) {
  const { path } = await context.params;
  const validPath = path.length === 1 ||
    (path.length === 2 && ["knowledge/search", "sync/mutations", "touchpoints/plan", "facebook/sync"].includes(path.join("/"))) ||
    (path.length === 3 && path[0] === "contacts" && path[2] === "autofill");
  if (!validPath) return apiError(new HttpError(404, "Endpoint not found."));
  if (path[0] === "uploads") return api(() => withTenant(request, ctx => prepareUpload(ctx, request),undefined,"short"));
  if (path[0] === "media") return uploadMedia(request);
  if (path[0] === "knowledge" && path[1] !== "search")
    return uploadKnowledge(request);
  if (path[0] === "sync" && path[1] === "mutations")
    return api(() =>
      withTenant(request, async (ctx) => {
        const envelope = z
          .object({
            clientMutationId: z.string().min(1).max(255),
            operation: z.string().min(1).max(100),
            entityId: z.string().min(1).max(100),
            baseVersion: z.string().max(200).optional(),
            payload: z.record(z.string(), z.unknown()).default({}),
          })
          .strict()
          .parse(await request.json());
        return syncMutation(ctx, envelope);
      }),
    );
  return api(async () => {
    if (["workspaces","members"].includes(path[0])) {
      await getUser(request);
      throw new HttpError(403, "Only employees can provision client accounts through Clients & team.");
    }
    if (path[0] === "contacts" && path[1] && path[2] === "autofill")
      return withTenant(request, async (ctx) => {
        if (!isJevConfigured())
          throw new HttpError(
            503,
            "Configure a Jev or OpenRouter API key to use autofill.",
          );
        const contact = await contactFor(ctx, path[1]);
        try {
          const fields = contact.page_id
            ? (await currentPool().query("select live->'fields' as fields from mori_private.page_bots where tenant_id=$1 and page_id=$2",[ctx.tenant.id,contact.page_id])).rows[0]?.fields ?? []
            : ctx.tenant.intake_fields;
          return await autofillContact({ ...ctx.tenant, intake_fields: fields }, contact, {
            actorId: ctx.userId,
            manual: true,
            db: ctx.db,
          });
        } catch (error) {
          if (error instanceof Error && error.message === "JEV_HTTP_402")
            throw new HttpError(503, "AI credits exhausted. Existing details were preserved.");
          throw new HttpError(
            502,
            "Jev could not complete autofill. Existing details were preserved. Check the AI connection and try again.",
          );
        }
      },undefined,"short");
    if (path[0] === "contacts")
      return withTenant(request, async (ctx) => {
        const body = z
          .object({
            name: z.string().trim().min(1).max(150),
            email: z.email().or(z.literal("")).optional(),
            phone: z.string().max(40).optional(),
            page_id: z.string().max(100).nullable().optional(),
            notes: z.string().max(10000).optional(),
          })
          .parse(await request.json());
        if (ctx.role !== "head" && !body.page_id)
          throw new HttpError(400, "Select an assigned Page for this contact.");
        if (body.page_id) {
          const { rows } = await ctx.db.query(
            "select id from mori_resources where tenant_id=$1 and id=$2 and type='page'",
            [ctx.tenant.id, body.page_id],
          );
          if (!rows[0]) throw new HttpError(400, "Select an accessible Page.");
        }
        const { rows } = await ctx.db.query(
          "insert into mori_contacts (tenant_id,name,email,phone,page_id,notes,assigned_to) values ($1,$2,$3,$4,$5,$6,$7) returning *",
          [
            ctx.tenant.id,
            body.name,
            body.email || null,
            body.phone || null,
            body.page_id || null,
            body.notes || "",
            ctx.userId,
          ],
        );
        await audit(ctx.db, ctx.tenant.id, ctx.userId, "contact.created", {
          contact_id: rows[0].id,
        });
        return rows[0];
      });
    if (path[0] === "orders")
      return withTenant(request, async (ctx) => {
        const body = z
          .object({
            contact_id: uuid,
            amount: z.coerce.number().positive().max(1e9),
            status: z.enum(["pending", "paid"]),
            notes: z.string().max(10000).default(""),
          })
          .parse(await request.json());
        await contactFor(ctx, body.contact_id);
        const { rows } = await ctx.db.query(
          "insert into mori_orders (tenant_id,contact_id,amount_minor,currency,status,notes,paid_at) values ($1,$2,$3,$4,$5,$6,$7) returning *",
          [
            ctx.tenant.id,
            body.contact_id,
            moneyMinor(body.amount),
            ctx.tenant.currency,
            body.status,
            body.notes,
            body.status === "paid" ? new Date() : null,
          ],
        );
        await recomputeContact(ctx, body.contact_id);
        await audit(ctx.db, ctx.tenant.id, ctx.userId, "order.created", {
          order_id: rows[0].id,
          amount_minor: rows[0].amount_minor,
        });
        return rows[0];
      });
    if (path[0] === "messages")
      return withTenant(request, async (ctx) => {
        const body = z
          .object({
            contact_id: uuid,
            text: z.string().trim().max(2000).default(""),
            media: mediaSchema.optional(),
            human_support: z.boolean().default(false),
          })
          .parse(await request.json());
        if (!body.text && !body.media)
          throw new HttpError(400, "Write a message or add an attachment.");
        if (body.media) validMedia(body.media.url);
        const contact = await contactFor(ctx, body.contact_id);
        const elapsed =
          Date.now() - Date.parse(contact.last_inbound_at || "1970-01-01");
        if (elapsed >= 86400000 && !body.human_support)
          throw new HttpError(
            400,
            "Confirm this is a manual support reply before using the Human Agent tag.",
          );
        if (body.text && body.media)
          throw new HttpError(
            400,
            "Send the text and attachment as separate messages.",
          );
        const result = await sendMessage(
          ctx.db,
          ctx.tenant.id,
          contact,
          body.text,
          "agent",
          body.media,
        );
        await ctx.db.query(
          "update mori_contacts set bot_state='human' where tenant_id=$1 and id=$2 and not opted_out",
          [ctx.tenant.id, contact.id],
        );
        await audit(ctx.db, ctx.tenant.id, ctx.userId, "message.sent", {
          contact_id: contact.id,
        });
        return result;
      },undefined,"short");
    if (path[0] === "knowledge" && path[1] === "search")
      return withTenant(request, async (ctx) => {
        const { question } = z
          .object({ question: z.string().trim().min(2).max(2000) })
          .parse(await request.json());
        return answerKnowledge(ctx.db, ctx.tenant.id, question, ctx.tenant);
      },undefined,"short");
    if (path[0] === "faqs")
      return withTenant(
        request,
        async (ctx) => {
          const body = z
            .object({
              question: z.string().trim().min(3).max(1000),
              answer: z.string().trim().min(1).max(10000),
              media_url: z.url().nullable().optional(),
              media_type: z
                .enum(["image", "video", "audio", "file"])
                .nullable()
                .optional(),
            })
            .parse(await request.json());
          if (body.media_url) validMedia(body.media_url);
          const { rows } = await ctx.db.query(
            "insert into mori_faqs (tenant_id,question,answer,media_url,media_type) values ($1,$2,$3,$4,$5) returning *",
            [
              ctx.tenant.id,
              body.question,
              body.answer,
              body.media_url || null,
              body.media_type || null,
            ],
          );
          return rows[0];
        },
        ["head", "admin"],
      );
    if (path[0] === "touchpoints" && path[1] === "plan")
      return withTenant(request, async (ctx) => {
        const { contact_id } = z
          .object({ contact_id: uuid })
          .parse(await request.json());
        const contact = await contactFor(ctx, contact_id);
        // Planning uses the service connection only after RLS verified this contact.
        await planTouchpoints(currentPool(), ctx.tenant, contact);
        return { ok: true };
      });
    if (path[0] === "facebook" && path[1] === "sync")
      return withTenant(
        request,
        async (ctx) => {
          const { syncAds } = await import("@/server/sync");
          // Reads ad accounts accessible to this administrator; tokens remain server-side.
          return syncAds(ctx.tenant, ctx.userId);
        },
        ["head", "admin"],"short",
      );
    throw new HttpError(404, "Endpoint not found.");
  });
}
async function recomputeContact(ctx: Context, contactId: string) {
  // A database trigger keeps conversion stage/timing correct for API and direct DB writes.
  await ctx.db.query(
    "select id from mori_contacts where tenant_id=$1 and id=$2",
    [ctx.tenant.id, contactId],
  );
}

export async function PATCH(request: Request, context: RouteContext) {
  const { path } = await context.params;
  return api(async () => {
    if (path.length !== (path[0] === "settings" ? 1 : 2))
      throw new HttpError(404, "Endpoint not found.");
    if (path[0] === "contacts" && path[1])
      return withTenant(request, async (ctx) => {
        const contact = await contactFor(ctx, path[1], true);
        const { baseVersion, ...body } = z
          .object({
            ...contactDetailsSchema.shape,
            baseVersion: z.string().optional(),
            stage: z.enum(["qualified", "not_qualified"]).optional(),
            bot_state: z.enum(["intake", "faq", "human", "stopped"]).optional(),
            notes: z.string().max(20000).optional(),
            objections: z.array(z.string().max(500)).max(30).optional(),
            form_answers: z
              .record(z.string().max(100), z.string().max(2000))
              .optional(),
            timezone: z.string().max(100).nullable().optional(),
            opted_out: z.boolean().optional(),
            assigned_to: uuid.nullable().optional(),
          })
          .strict()
          .parse(await request.json());
        if (baseVersion && contact.updated_at !== baseVersion)
          throw new HttpError(409, "This contact changed. Reopen the profile before saving.");
        if (body.assigned_to) {
          const candidate = await ctx.db.query(
            `select 1 from mori_memberships m where m.tenant_id=$1 and m.user_id=$2
              and (m.role='head' or (m.role in ('admin','member') and exists (
                select from mori_assignments a where a.tenant_id=m.tenant_id
                and a.user_id=m.user_id and a.resource_id=$3)))`,
            [ctx.tenant.id, body.assigned_to, contact.page_id]);
          if (!candidate.rowCount) throw new HttpError(403, "Choose an employee with access to this Page.");
        }
        if (body.stage && contact.converted_at)
          throw new HttpError(
            409,
            "A contact with paid orders remains converted. Refund or cancel the orders first.",
          );
        if (body.timezone && !DateTime.now().setZone(body.timezone).isValid)
          throw new HttpError(400, "Enter a valid IANA timezone.");
        if (
          body.bot_state &&
          body.bot_state !== "stopped" &&
          contact.opted_out &&
          body.opted_out !== false
        )
          throw new HttpError(
            409,
            "Obtain renewed consent and clear the opt-out before resuming.",
          );
        const entries = Object.entries(body);
        if (!entries.length) return { ok: true };
        const sets = entries.map(([key], i) => `${key}=$${i + 3}`).join(",");
        await ctx.db.query(
          `update mori_contacts set ${sets} where tenant_id=$1 and id=$2`,
          [
            ctx.tenant.id,
            contact.id,
            ...entries.map(([key, v]) =>
              ["form_answers", "objections", "custom_fields", "tags"].includes(key)
                ? JSON.stringify(v)
                : v,
            ),
          ],
        );
        if (
          body.bot_state === "stopped" ||
          body.bot_state === "human" ||
          body.opted_out
        )
          await ctx.db.query(
            "update mori_touchpoints set status='cancelled',reason='Stopped or handed to a human' where tenant_id=$1 and contact_id=$2 and status='scheduled'",
            [ctx.tenant.id, contact.id],
          );
        await audit(ctx.db, ctx.tenant.id, ctx.userId, "contact.updated", {
          contact_id: contact.id,
          fields: entries.map(([key]) => key),
        });
        return { ok: true, updated_at: (await contactFor(ctx, contact.id)).updated_at };
      });
    if (path[0] === "orders" && path[1])
      return withTenant(request, async (ctx) => {
        const id = uuid.parse(path[1]);
        const body = z
          .object({
            status: z.enum(["pending", "paid", "cancelled", "refunded"]),
            notes: z.string().max(10000).optional(),
          })
          .parse(await request.json());
        const { rows } = await ctx.db.query(
          "update mori_orders set status=$3,paid_at=case when $3='paid' then coalesce(paid_at,now()) else paid_at end,notes=coalesce($4,notes) where tenant_id=$1 and id=$2 returning contact_id",
          [ctx.tenant.id, id, body.status, body.notes ?? null],
        );
        if (!rows[0]) throw new HttpError(404, "Order not found.");
        await recomputeContact(ctx, rows[0].contact_id);
        await audit(ctx.db, ctx.tenant.id, ctx.userId, "order.status_changed", {
          order_id: id,
          status: body.status,
        });
        return { ok: true };
      });
    if (path[0] === "settings")
      return withTenant(
        request,
        async (ctx) => {
          const field = z.object({
            key: z
              .string()
              .regex(/^[a-z][a-z0-9_]*$/)
              .max(50),
            label: z.string().trim().min(1).max(500),
            required: z.boolean(),
            type: z.enum(["text", "email", "phone", "number", "choice"]),
            options: z.array(z.string().min(1).max(200)).max(30).optional(),
            qualify: z.array(z.string().max(200)).max(30).optional(),
          });
          const body = z
            .object({
              name: z.string().trim().min(2).max(100).optional(),
              timezone: z.string().max(100).optional(),
              business_profile: businessProfileSchema.optional(),
              expense_percent: z.number().min(0).max(100).optional(),
              expense_threshold_minor: z
                .number()
                .int()
                .nonnegative()
                .max(1e11)
                .optional(),
              automation_enabled: z.boolean().optional(),
              autofill_enabled: z.boolean().optional(),
              aov_spend_multiplier: z.number().min(0.5).max(10).optional(),
              intake_fields: z.array(field).min(1).max(20).optional(),
              followup_templates: z
                .array(z.string().trim().min(1).max(2000))
                .length(7)
                .optional(),
            })
            .strict()
            .parse(await request.json());
          if (body.timezone && !DateTime.now().setZone(body.timezone).isValid)
            throw new HttpError(400, "Enter a valid IANA timezone.");
          if (
            body.intake_fields &&
            new Set(body.intake_fields.map((f) => f.key)).size !==
              body.intake_fields.length
          )
            throw new HttpError(400, "Form field keys must be unique.");
          if (
            body.intake_fields?.some(
              (f) => f.type === "choice" && !f.options?.length,
            )
          )
            throw new HttpError(400, "Choice fields need at least one option.");
          const entries = Object.entries(body);
          if (!entries.length) return { ok: true };
          await ctx.db.query(
            `update mori_tenants set ${entries.map(([k], i) => `${k}=$${i + 2}`).join(",")} where id=$1`,
            [
              ctx.tenant.id,
              ...entries.map(([k, v]) =>
                ["intake_fields", "followup_templates", "business_profile"].includes(k)
                  ? JSON.stringify(v)
                  : v,
              ),
            ],
          );
          await audit(ctx.db, ctx.tenant.id, ctx.userId, "settings.updated", {
            fields: entries.map(([k]) => k),
          });
          return { ok: true };
        },
        ["head", "admin"],
      );
    if (path[0] === "ads" && path[1])
      return withTenant(
        request,
        async (ctx) => {
          const body = z
            .object({ automation_enabled: z.boolean() })
            .parse(await request.json());
          const result = await ctx.db.query(
            "update mori_ads set automation_enabled=$3 where tenant_id=$1 and id=$2 returning id",
            [ctx.tenant.id, path[1], body.automation_enabled],
          );
          if (!result.rows[0]) throw new HttpError(404, "Ad not found.");
          await audit(
            ctx.db,
            ctx.tenant.id,
            ctx.userId,
            "ad.automation_changed",
            { ad_id: path[1], enabled: body.automation_enabled },
          );
          return { ok: true };
        },
        ["head", "admin"],
      );
    if (path[0] === "touchpoints" && path[1])
      return withTenant(request, async (ctx) => {
        const result = await ctx.db.query(
          "update mori_touchpoints set status='cancelled',reason='Cancelled by agent' where tenant_id=$1 and id=$2 and status in ('scheduled','needs_human','blocked') returning id",
          [ctx.tenant.id, uuid.parse(path[1])],
        );
        if (!result.rows[0])
          throw new HttpError(
            404,
            "Touchpoint not found or already completed.",
          );
        return { ok: true };
      });
    throw new HttpError(404, "Endpoint not found.");
  });
}

export async function DELETE(request: Request, context: RouteContext) {
  const { path } = await context.params;
  return api(() =>
    withTenant(
      request,
      async (ctx) => {
        if (!["faqs", "knowledge"].includes(path[0]) || path.length !== 2)
          throw new HttpError(404, "Endpoint not found.");
        const table = path[0] === "faqs" ? "mori_faqs" : "mori_documents";
        const deleted = await ctx.db.query(
          `delete from ${table} where tenant_id=$1 and id=$2`,
          [ctx.tenant.id, uuid.parse(path[1])],
        );
        if (!deleted.rowCount) throw new HttpError(404, "Record not found.");
        await audit(ctx.db, ctx.tenant.id, ctx.userId, `${path[0]}.deleted`, {
          id: path[1],
        });
        return { ok: true };
      },
      ["head", "admin"],
    ),
  );
}

async function uploadKnowledge(request: Request) {
  return api(async () => {
    const file = await withTenant(request, ctx => readUpload(ctx, request, "knowledge"),
      ["head", "admin"], "short");
    // Parse before checking out a connection, then reauthorize the atomic write.
    const result = await extractKnowledge(file).then(
      chunks => ({chunks}),
      () => ({error:"Could not extract text. Check the file type and contents."}),
    );
    return withTenant(request, async ctx => {
      const {rows:[{id}]} = await ctx.db.query(
        "insert into mori_documents (tenant_id,name) values ($1,$2) returning id",
        [ctx.tenant.id, file.name.slice(0,250)],
      );
      if ("error" in result) {
        await ctx.db.query("update mori_documents set status='failed',error=$3 where tenant_id=$1 and id=$2",
          [ctx.tenant.id,id,result.error]);
        return {id,status:"failed",error:result.error};
      }
      const {chunks}=result;
      if (process.env.EMBEDDING_API_KEY) {
        await syncMetadata(ctx,"insert into mori_private.index_jobs(tenant_id,document_id,chunks) values($1,$2,$3)",
          [ctx.tenant.id,id,JSON.stringify(chunks)]);
        return {id,status:"processing",chunk_count:chunks.length};
      }
      await ctx.db.query(
        "insert into mori_chunks (tenant_id,document_id,chunk_index,content) select $1,$2,ordinality-1,content from unnest($3::text[]) with ordinality as parts(content,ordinality)",
        [ctx.tenant.id,id,chunks],
      );
      await ctx.db.query("update mori_documents set status='ready',chunk_count=$3 where tenant_id=$1 and id=$2",
        [ctx.tenant.id,id,chunks.length]);
      return {id,status:"ready",chunk_count:chunks.length};
    },["head","admin"]);
  });
}
async function uploadMedia(request: Request) {
  return api(() =>
    withTenant(request, async (ctx) => {
      const file = await readUpload(ctx, request, "media");
      const allowed = [
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif",
        "video/mp4",
        "video/webm",
        "audio/mpeg",
        "audio/mp4",
        "audio/wav",
        "application/pdf",
      ];
      if (!allowed.includes(file.type))
        throw new HttpError(
          400,
          "Use a JPG, PNG, WebP, GIF, MP4, WebM, MP3, M4A, WAV, or PDF file.",
        );
      if (!process.env.CLOUDINARY_API_SECRET)
        throw new HttpError(503, "Cloudinary credentials are missing.");
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const public_id = `mori/${randomUUID()}`;
      const signature = createHash("sha1")
        .update(
          `public_id=${public_id}&timestamp=${timestamp}${process.env.CLOUDINARY_API_SECRET}`,
        )
        .digest("hex");
      const upload = new FormData();
      upload.set("file", file);
      upload.set("public_id", public_id);
      upload.set("timestamp", timestamp);
      upload.set("api_key", process.env.CLOUDINARY_API_KEY!);
      upload.set("signature", signature);
      const response = await fetch(
        `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/auto/upload`,
        { method: "POST", body: upload, signal: AbortSignal.timeout(60000) },
      );
      if (!response.ok)
        throw new HttpError(
          502,
          "Cloudinary upload failed. Check your credentials and file type.",
        );
      const result = await response.json();
      return {
        url: result.secure_url,
        public_id: result.public_id,
        type: file.type.startsWith("image")
          ? "image"
          : file.type.startsWith("video")
            ? "video"
            : file.type.startsWith("audio")
              ? "audio"
              : "file",
        name: file.name,
      };
    },undefined,"short"),
  );
}
