import { z } from "zod";
import { api, HttpError, withTenant, type Context } from "@/server/auth";
import { audit, currentPool, transaction, type DB } from "@/server/db";
import { decrypt } from "@/server/crypto";
import { graph } from "@/server/facebook";
import { answerKnowledge } from "@/server/knowledge";
import { withUsage } from "@/server/ai-usage";
import { botSubscriptionActive } from "@/server/subscriptions";
import { readScreenshot } from "@/server/studio-image";
import { onboardingSchema } from "@/lib/agency";
import { configurePage, defaultDraft, greeting, studioSchema, type Post } from "@/lib/bot-studio";
import { isOptOutMessage } from "@/lib/intake";

const page = z.string().min(1).max(128);
const revision = z.int().nonnegative();
const version = z.int().positive();
const input = z.discriminatedUnion("action", [
  z.strictObject({action:z.literal("save"), page, revision, config:studioSchema}),
  z.strictObject({action:z.literal("publish"), page, revision, config:studioSchema}),
  z.strictObject({action:z.literal("toggle"), page, revision, enabled:z.boolean()}),
  z.strictObject({action:z.literal("restore"), page, revision, version}),
  z.strictObject({action:z.literal("preview"), page, config:studioSchema.optional(), question:z.string().trim().min(1).max(1000)}),
  z.strictObject({action:z.literal("import"), page, after:z.string().max(8192).optional()}),
  z.strictObject({action:z.literal("screenshot"), page, image:z.string().max(1350000)}),
  z.strictObject({action:z.literal("posts"), page, offset:z.int().nonnegative().max(1000000)}),
]);
type Action = z.infer<typeof input>;
const roles = ["head","admin","member","client"] as const;

// Verify ownership with the caller's row-level policies before reading any
// private data. A client can only preview a published bot or change its switch.
async function authorize(ctx: Context, id: string) {
  const {rows:[resource]} = await ctx.db.query(
    "select name from mori_resources where tenant_id=$1 and id=$2 and type='page' and status='connected'",
    [ctx.tenant.id, id]);
  if (!resource) throw new HttpError(403,"This Page is unavailable to your account.");
  return resource.name as string;
}
async function readBot(db:DB, keys:string[], lock=false) {
  const { rows:[bot] } = await db.query(
    "select enabled,revision,version,draft,live from mori_private.page_bots where tenant_id=$1 and page_id=$2" +
      (lock ? " for update" : ""), keys);
  if (!bot) throw new HttpError(404,"This Page has no bot yet.");
  return bot;
}
async function readState(ctx:Context,id:string,name:string) {
  const db = currentPool();
  const keys = [ctx.tenant.id,id];
  const bot = await readBot(db,keys);
  const base = {enabled:bot.enabled, revision:bot.revision, version:bot.version,
    activePlan:await botSubscriptionActive(ctx.tenant.id)};
  if (ctx.role==="client") return base;
  const {rows:versions} = await db.query(
    "select version,created_at from mori_private.bot_versions where tenant_id=$1 and page_id=$2 order by version desc limit 50",keys);
  const {rows:[onboard]} = await db.query(
    "select details from mori_private.onboarding where tenant_id=$1",[ctx.tenant.id]);
  const onboarding = onboardingSchema.safeParse(onboard?.details);
  return {...base, versions, vision:!!(process.env.MORI_VISION_MODEL && process.env.OPENROUTER_API_KEY),
    onboarding:onboarding.success ? onboarding.data : null,
    config:studioSchema.parse(bot.draft ?? bot.live ?? defaultDraft(ctx.tenant,name))};
}
export async function GET(request: Request) {
  return api(() => withTenant(request,async ctx => {
    const id = page.parse(new URL(request.url).searchParams.get("page"));
    return readState(ctx,id,await authorize(ctx,id));
  },[...roles],"short"));
}

// A single bounded Graph page per call. The caller can stop and resume without
// a second subscription or sending posts to an external inference provider.
async function importPosts(ctx:Context,action:Extract<Action,{action:"import"}>) {
  const keys = [ctx.tenant.id,action.page];
  const {rows:[resource]} = await currentPool().query(
    "select token_encrypted from mori_resources where tenant_id=$1 and id=$2 and type='page' and status='connected'",keys);
  if (!resource || !/^\d+$/.test(action.page)) throw new HttpError(409,"Reconnect this Facebook Page.");
  const data = await graph<{
    data:{id:string;message?:string;permalink_url?:string;created_time?:string}[];
    paging?:{next?:string;cursors?:{after?:string}};
  }>(action.page+"/published_posts",decrypt(resource.token_encrypted),
    {fields:"id,message,permalink_url,created_time", limit:"50",...(action.after ? {after:action.after}:{})});
  const posts: Post[] = [];
  for (const entry of data.data) {
    if (!entry.message?.trim()) continue;
    const time = Date.parse(entry.created_time ?? "");
    posts.push({post_id:entry.id,message:entry.message.slice(0,10000),
      permalink:/^https:\/\/(?:[a-z0-9-]+\.)*facebook\.com\//i.test(entry.permalink_url ?? "") ? entry.permalink_url! : null,
      posted_at:Number.isFinite(time) ? new Date(time).toISOString() : null});
  }
  await authorize(ctx,action.page);
  await currentPool().query(
    `insert into mori_private.bot_posts(tenant_id,page_id,post_id,message,permalink,posted_at)
     select $1,$2,post_id,message,permalink,posted_at from jsonb_to_recordset($3)
       as p(post_id text,message text,permalink text,posted_at timestamptz)
     on conflict (tenant_id,page_id,post_id) do update set message=excluded.message,
       permalink=excluded.permalink, posted_at=excluded.posted_at, imported_at=now()`,
    [...keys,JSON.stringify(posts)]);
  const cursor = data.paging?.next ? data.paging.cursors?.after : null;
  if (data.paging?.next && (!cursor || cursor===action.after))
    throw new HttpError(502,"Facebook returned an invalid pagination cursor.");
  return {imported:posts.length, skipped:data.data.length-posts.length, cursor};
}

async function act(ctx:Context,action:Action) {
  const id = action.page;
  const name = await authorize(ctx,id);
  const keys = [ctx.tenant.id,id];
  const client = ctx.role==="client";
  if (client && action.action!=="toggle" && action.action!=="preview")
    throw new HttpError(403,"Only your team can manage published bot content.");
  if (action.action==="posts") {
    const { rows } = await currentPool().query(
      `select post_id,message,permalink,posted_at from mori_private.bot_posts where tenant_id=$1 and page_id=$2
        order by posted_at desc,post_id offset $3 limit 26`,[...keys,action.offset]);
    return {posts:rows.slice(0,25),more:rows.length>25};
  }
  if (action.action==="import") return importPosts(ctx,action);
  if (action.action==="screenshot") return readScreenshot(ctx.tenant.id,id,action.image);
  if (action.action==="preview") {
    const bot = await readBot(currentPool(),keys);
    const config = client ? bot.live : action.config;
    if (!config) throw new HttpError(409,"This bot has no published version yet.");
    const parsed = studioSchema.parse(config);
    if (isOptOutMessage(action.question)) return {answer:"Automation would stop without sending a reply."};
    if (/^(hello|hi|hey|kumusta|start)[!. ]*$/i.test(action.question))
      return {answer:[greeting(parsed),parsed.fields.find(f=>f.required)?.label].filter(Boolean).join("\n\n")};
    if (/\b(human|real person|agent|representative|kausap na tao)\b/i.test(action.question))
      return {answer:parsed.handoff || "A person will help you from here."};
    if (client && !await botSubscriptionActive(ctx.tenant.id)) throw new HttpError(409,"This plan is inactive.");
    const result = await withUsage({tenant:ctx.tenant.id,page:id,purpose:"playground"},
      () => answerKnowledge(client ? currentPool() : ctx.db,ctx.tenant.id,action.question,configurePage(ctx.tenant,parsed,true)));
    return {answer:result.answer || parsed.handoff || "A team member would take over this conversation."};
  }
  if (action.action==="toggle" && action.enabled && !await botSubscriptionActive(ctx.tenant.id))
    throw new HttpError(409,"Activate the subscription before starting this bot.");
  await transaction(async db => {
    // Serialize the tenant's scheduling hint and check grants again after the
    // lock. A recently demoted or unassigned user must not publish changes.
    const actor = await db.query(
      `select 1 from mori_tenants t join mori_memberships m on m.tenant_id=t.id
       join mori_resources r on r.tenant_id=t.id and r.id=$2
       where t.id=$1 and t.archived_at is null and r.type='page' and r.status='connected'
         and m.user_id=$3 and m.role=$4 and (m.role in ('head','client') or exists
           (select from mori_assignments a where a.tenant_id=t.id and a.user_id=$3 and a.resource_id=$2))
       for update of t for share of m,r`, [...keys,ctx.userId,ctx.role]);
    if (!actor.rowCount) throw new HttpError(403,"Your access to this Page changed.");
    const bot = await readBot(db,keys,true);
    if (action.revision!==bot.revision) throw new HttpError(409,"Another person updated this bot. Reload the latest version.");
    if (action.action==="toggle") {
      if (action.enabled && !bot.live) throw new HttpError(409,"Publish a bot before switching it on.");
      await db.query("update mori_private.page_bots set enabled=$3,revision=revision+1,updated_at=now() where tenant_id=$1 and page_id=$2",
        [...keys,action.enabled]);
      await db.query("update mori_tenants set bot_enabled=exists(select from mori_private.page_bots where tenant_id=$1 and enabled) where id=$1",[ctx.tenant.id]);
    } else {
      const config = action.action==="restore"
        ? (await db.query("select config from mori_private.bot_versions where tenant_id=$1 and page_id=$2 and version=$3",
          [...keys,action.version])).rows[0]?.config : action.config;
      if (!config) throw new HttpError(404,"Version not found.");
      const publish = action.action==="publish";
      if (publish) await db.query(
        "insert into mori_private.bot_versions(tenant_id,page_id,version,config,actor_id) values ($1,$2,$3,$4,$5)",
        [...keys,bot.version+1,config,ctx.userId]);
      await db.query(
        `update mori_private.page_bots set draft=$3,live=case when $4 then $3 else live end,
         version=version+case when $4 then 1 else 0 end,revision=revision+1,updated_at=now()
         where tenant_id=$1 and page_id=$2`,[...keys,config,publish]);
    }
    await audit(db,ctx.tenant.id,ctx.userId,"studio."+action.action,
      {page_id:id,revision:bot.revision+1,...(action.action==="toggle"?{enabled:action.enabled}:{})});
  });
  return readState(ctx,id,name);
}
export async function POST(request:Request) {
  return api(() => withTenant(request,async ctx => {
    const raw = await request.text();
    if (Buffer.byteLength(raw)>1500000) throw new HttpError(413,"The studio draft is too large.");
    return act(ctx,input.parse(JSON.parse(raw)));
  },[...roles],"short"));
}
