import { z } from "zod";
import { api, HttpError, withTenant } from "@/server/auth";
import { audit } from "@/server/db";
import { syncContactProfile } from "@/server/contact-profile";

const action = z.discriminatedUnion("action", [
  z.strictObject({action:z.literal("refresh")}),
  z.strictObject({action:z.literal("share"), id:z.uuid(), userId:z.uuid(), remove:z.boolean()}),
]);

export async function POST(request: Request) {
  return api(async () => {
    const body = action.parse(await request.json());
    return withTenant(request, async ctx => {
    const tenant = ctx.tenant.id;
    if (body.action === "refresh") {
      // RLS chooses the batch. The worker enriches future incoming messages independently.
      const {rows} = await ctx.db.query(`select id from mori_contacts where tenant_id=$1
        and source='messenger' and name='Messenger contact' and messenger_name is null
        and exists(select 1 from mori_resources r where r.tenant_id=mori_contacts.tenant_id and r.id=mori_contacts.page_id and r.status='connected')
        and last_inbound_at is not null and not opted_out and external_id ~ '^[0-9]+$'
        and (profile_checked_at is null or profile_checked_at < now()-interval '24 hours')
        order by profile_checked_at nulls first, first_inquiry_at desc limit 8`,[tenant]);
      let found=0;
      for (const row of rows) {
        if (await syncContactProfile(tenant,row.id).catch(()=>false)) found++;
      }
      return {found, checked:rows.length};
    }
    const args=[tenant,body.id,body.userId];
    const {rowCount} = body.remove
      ? await ctx.db.query("delete from mori_contact_shares where tenant_id=$1 and contact_id=$2 and user_id=$3",args)
      : await ctx.db.query(`insert into mori_contact_shares(tenant_id,contact_id,user_id,shared_by)
          select $1,$2,$3,$4 where exists(select from mori_contacts c
          join mori_memberships m on c.tenant_id=m.tenant_id
          where c.tenant_id=$1 and c.id=$2 and m.user_id=$3 and
          (m.role='head' or (m.role in ('admin','member') and exists(
            select from mori_assignments a where a.tenant_id=c.tenant_id and a.user_id=m.user_id and a.resource_id=c.page_id))))
          on conflict do nothing`,[...args,ctx.userId]);
    if (!rowCount) throw new HttpError(403,"This share is unavailable. Check the employee’s Page access.");
    await audit(ctx.db,tenant,ctx.userId,body.remove?"contact.unshared":"contact.shared",
      {contact_id:body.id,user_id:body.userId});
    return {ok:true};
    }, undefined, body.action==="refresh" ? "short" : "atomic");
  });
}

export async function GET(request:Request) {
  return api(() => withTenant(request, async ctx => {
    const id=z.uuid().parse(new URL(request.url).searchParams.get("id"));
    const args=[ctx.tenant.id,id];
    const row=await ctx.db.query("select 1 from mori_contacts where tenant_id=$1 and id=$2",args);
    if (!row.rowCount) throw new HttpError(404,"Contact unavailable.");
    // Expose only actor, field names and time, never the rest of the tenant audit log.
    await ctx.db.query("reset role");
    const changes = (await ctx.db.query(`select a.created_at,a.action,m.name,
      case when jsonb_typeof(a.details->'fields')='array' then a.details->'fields' end as fields
      from mori_audit a left join mori_memberships m on m.tenant_id=a.tenant_id and m.user_id=a.actor_id
      where a.tenant_id=$1 and a.details->>'contact_id'=$2 and a.action like 'contact.%'
      order by a.created_at desc limit 25`,args)).rows;
    const usage = (await ctx.db.query(`select model,count(*)::int calls,
        sum(input_tokens)::bigint as input,sum(output_tokens)::bigint as output,
        sum(cost_usd) cost,count(*) filter(where cost_usd is null)::int as unpriced
        from mori_private.ai_usage_events where tenant_id=$1 and contact_id=$2 group by model order by model`,args)).rows;
    await ctx.db.query("set local role authenticated");
    return {changes,usage};
  }));
}
