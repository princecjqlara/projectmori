import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import { z } from "zod";
import { DEFAULT_FIELDS, DEFAULT_FOLLOWUPS } from "@/lib/domain";
import {
  canInviteEmployee, canManageEmployee, monthlyPeriod, onboardingSchema,
  type AgencyView, type Subscription,
} from "@/lib/agency";
import { adminSupabase, getUser, HttpError } from "./auth";
import { audit, onShard, pool, shards, transaction, type DB } from "./db";
import { createWorkspace, listWorkspaces, recordIdentity, refreshMembershipRoutes, workspaceShard } from "./workspace-shards";
import { findEmployee, type Employee } from "./agency-access";

const name = z.string().trim().min(2).max(100);
const email = z.email().max(254).toLowerCase();
const actions = z.discriminatedUnion("action", [
  z.strictObject({ action:z.literal("create"),name,operation:z.uuid().optional() }),
  z.strictObject({ action:z.literal("employee"), name,email,role:z.enum(["member","admin"]),leaderId:z.uuid().nullable() }),
  z.strictObject({ action:z.literal("invite"), name,email }),
  z.strictObject({ action:z.literal("assign"), userId:z.uuid(), resources:z.array(z.string().min(1).max(100)).max(500), revoke:z.boolean() }),
  z.strictObject({ action:z.literal("suspend"),userId:z.uuid(),suspended:z.boolean() }),
  z.strictObject({ action:z.literal("removeClient"),userId:z.uuid() }),
  z.strictObject({ action:z.literal("archive"), id:z.uuid(), archived:z.boolean() }),
  z.strictObject({ action:z.literal("onboard"), details:onboardingSchema,submit:z.boolean(),revision:z.int().nonnegative() }),
  z.strictObject({ action:z.literal("plan"), plan:name, amount_minor:z.int().min(0).max(100000000000),
    state:z.enum(["trial","active","paused","cancelled"]), date:z.iso.date(), allowance:z.int().positive().nullable(),cost_limit_usd:z.number().positive().max(1000000).nullable().optional(),
    grace_days:z.int().min(0).max(31) }),
  z.strictObject({ action:z.literal("payment"), reference:z.string().trim().min(1).max(100), amount_minor:z.int().positive().max(100000000000) }),
]);
type Action = z.infer<typeof actions>;
type Selected = NonNullable<AgencyView["current"]>;
type Scope = {id:string; name:string; currency:string; timezone:string; role:Selected["role"]};
function deny(): never {
  throw new HttpError(403,"This action requires access to the selected client or team.");
}
const central = <T>(fn:(db:DB)=>Promise<T>) => onShard(shards[0],()=>transaction(fn));

async function activity(db:DB, employee:Employee, action:string, id?:string) {
  await db.query(
    "insert into mori_private.agency_activity(org_id,actor_id,tenant_id,action) values ($1,$2,$3,$4)",
    [employee.org_id,employee.user_id,id ?? null,action],
  );
}

// All privileged shard operations derive their scope from a current membership,
// including when a client supplies a tenant id from a different tab.
async function scoped<T>(id:string,userId:string,employee:Employee|null,
  run:(db:DB,scope:Scope)=>Promise<T>, restore=false) {
  const client = (await pool.query(
    "select org_id from mori_private.clients where tenant_id=$1 and ($2 or archived_at is null)",
    [id,restore],
  )).rows[0];
  if (!client || (employee && client.org_id !== employee.org_id)) deny();
  return onShard(await workspaceShard(id),()=>transaction(async db=>{
    const scope = (await db.query<Scope>(`select t.id,t.name,t.currency,t.timezone,m.role
      from mori_tenants t join mori_memberships m on t.id=m.tenant_id
      where t.id=$1 and m.user_id=$2 and ($3 or t.archived_at is null) for share of t,m`,
      [id,userId,restore])).rows[0];
    if (!scope || scope.role !== (employee?.role ?? "client")) deny();
    return run(db,scope);
  }));
}

async function provision(employee: Employee, businessName:string, operation:string=randomUUID()) {
  const {rows:[op]}=await pool.query(`insert into mori_private.client_operations as o(id,actor,tenant_id,business_name)
    values ($1,$2,$3,$4) on conflict(id) do update set actor=excluded.actor
    where o.actor=excluded.actor and o.business_name=excluded.business_name returning tenant_id,completed_at`,
    [operation,employee.user_id,randomUUID(),businessName]);
  if(!op) throw new HttpError(409,"Client request already used.");
  const id=op.tenant_id;
  if(op.completed_at)return {id};
  const existing=await pool.query("select 1 from mori_private.tenant_routes where tenant_id=$1",[id]);
  const team = (await pool.query<Employee>(`select * from mori_private.employees where org_id=$1 and suspended_at is null
    and (role='head' or user_id=$2 or user_id=$3)`,[employee.org_id,employee.user_id,employee.leader_id])).rows;
  if (!team.some(p=>p.role==="head")) deny();
  // Keep an interrupted provision inaccessible until directory and plan exist.
  if(!existing.rowCount) await createWorkspace(employee.user_id,async db=>{
    await db.query(`insert into mori_tenants(id,name,intake_fields,followup_templates,archived_at)
      values ($1,$2,$3,$4,now())`, [id,businessName,JSON.stringify(DEFAULT_FIELDS),JSON.stringify(DEFAULT_FOLLOWUPS)]);
    for (const person of team) {
      await recordIdentity(db,person.user_id);
      await db.query("insert into mori_memberships(tenant_id,user_id,role,name,email) values($1,$2,$3,$4,$5)",
        [id,person.user_id,person.role,person.name,person.email]);
    }
    await audit(db,id,employee.user_id,"client.created");
    return {id};
  });
  await refreshMembershipRoutes(id);
  await central(async db=>{
    if((await db.query("select completed_at from mori_private.client_operations where id=$1 for update",[operation])).rows[0].completed_at)return;
    await db.query("insert into mori_private.clients(tenant_id,org_id,name,created_by) values ($1,$2,$3,$4) on conflict(tenant_id) do nothing",
      [id,employee.org_id,businessName,employee.user_id]);
    await db.query(`insert into mori_private.subscriptions
      (tenant_id,plan,currency,amount_minor,state,started_at,period_start,period_end)
      values ($1,'Pending activation','PHP',0,'pending',now(),now(),now()+interval '1 month') on conflict(tenant_id) do nothing`, [id]);
    await activity(db,employee,"client.created",id);
  });
  await onShard(await workspaceShard(id),()=>transaction(async db=>{
    await db.query("update mori_tenants set archived_at=null where id=$1",[id]);
  }));
  await pool.query("update mori_private.client_operations set completed_at=now() where id=$1",[operation]);
  return {id};
}

async function identity(address:string, fullName:string) {
  const existing = (await pool.query(
    "select id,email_confirmed_at from auth.users where lower(email)=$1 limit 1",[address],
  )).rows[0];
  if (existing) {
    if (!existing.email_confirmed_at) throw new HttpError(409,"This address has an outstanding invitation. Ask them to confirm it first.");
    return {id:existing.id as string,invited:false};
  }
  const origin = process.env.APP_URL;
  if (!origin) throw new HttpError(503,"Invitation delivery requires APP_URL.");
  const {data,error} = await adminSupabase().auth.admin.inviteUserByEmail(address,{
    data:{full_name:fullName},redirectTo:new URL("/auth/callback?next=/set-password",origin).toString(),
  });
  if (error || !data.user) throw new HttpError(400,"Invitation delivery failed. Check email delivery settings and try again.");
  return {id:data.user.id,invited:true};
}

async function inviteEmployee(employee: Employee, body: Extract<Action,{action:"employee"}>) {
  if (!canInviteEmployee(employee,body.role)) deny();
  const leader = body.role==="admin" ? null : employee.role==="admin" ? employee.user_id : body.leaderId;
  if (leader) {
    const manager = await findEmployee(leader);
    if (!manager || manager.org_id!==employee.org_id || manager.role!=="admin") deny();
  }
  const person = await identity(body.email,body.name);
  // Team leaders cannot convert existing customer logins to staff.
  if (!person.invited && employee.role!=="head")
    throw new HttpError(403,"Ask the Head to enroll an existing login.");
  if (!person.invited && (await listWorkspaces(person.id)).some(w=>w.role==="client")) deny();
  await central(async db=>{
    const inserted = await db.query(`insert into mori_private.employees(org_id,user_id,role,name,email,leader_id)
      values($1,$2,$3,$4,$5,$6) on conflict (user_id) do nothing`,
      [employee.org_id,person.id,body.role,body.name,body.email,leader]);
    if (!inserted.rowCount) throw new HttpError(409,"This login is already on a team.");
    await activity(db,employee,"employee.invited");
  });
  return {invited:person.invited};
}

async function assign(db:DB, scope:Scope, employee:Employee, target:Employee,
  body:Extract<Action,{action:"assign"}>) {
  if (!canManageEmployee(employee,target)) deny();
  const ids = Array.from(new Set(body.resources));
  const grants = await db.query(`select id from mori_resources r where tenant_id=$1 and id=any($2::text[])
    and ($3='head' or exists(select from mori_assignments a where a.tenant_id=r.tenant_id
      and a.resource_id=r.id and a.user_id=$4)) for share`, [scope.id,ids,employee.role,employee.user_id]);
  if (grants.rowCount !== ids.length) deny();
  const args = [scope.id,target.user_id];
  const existing = (await db.query("select role from mori_memberships where tenant_id=$1 and user_id=$2 for update",args)).rows[0];
  if (existing && existing.role!==target.role) deny();
  if (employee.role!=="head" && (await db.query(`select 1 from mori_assignments a
    where a.tenant_id=$1 and a.user_id=$2 and not exists(select from mori_assignments other
    where other.tenant_id=$1 and other.user_id=$3 and other.resource_id=a.resource_id)`,
    [...args,employee.user_id])).rowCount) deny();
  if (body.revoke) {
    await db.query("update mori_contacts set assigned_to=null where tenant_id=$1 and assigned_to=$2",args);
    await db.query("delete from mori_memberships where tenant_id=$1 and user_id=$2",args);
  } else {
    await recordIdentity(db,target.user_id);
    await db.query(`insert into mori_memberships(tenant_id,user_id,role,name,email)
      values ($1,$2,$3,$4,$5) on conflict do nothing`,[...args,target.role,target.name,target.email]);
    await db.query("delete from mori_assignments where tenant_id=$1 and user_id=$2 and not (resource_id=any($3::text[]))",[...args,ids]);
    await db.query("insert into mori_assignments(tenant_id,user_id,resource_id) select $1,$2,unnest($3::text[]) on conflict do nothing",[...args,ids]);
  }
  await audit(db,scope.id,employee.user_id,body.revoke?"access.revoked":"access.assigned",{user_id:target.user_id,resources:ids});
}

async function billing(employee:Employee, scope:Scope, body:Extract<Action,{action:"plan"|"payment"}>) {
  if (employee.role==="member") deny();
  await central(async db=>{
    if (body.action==="plan") {
      const {start,end} = monthlyPeriod(body.date,scope.timezone);
      await db.query(`insert into mori_private.subscriptions as s
        (tenant_id,plan,currency,amount_minor,allowance,state,started_at,period_start,period_end,grace_days,cost_limit_usd)
        values ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10) on conflict (tenant_id) do update set
        plan=excluded.plan, currency=excluded.currency,amount_minor=excluded.amount_minor,
        allowance=excluded.allowance,cost_limit_usd=excluded.cost_limit_usd,state=excluded.state,grace_days=excluded.grace_days,
        started_at=case when s.state='pending' then excluded.period_start else least(s.started_at,excluded.period_start) end,
        period_start=excluded.period_start,period_end=excluded.period_end`,
      [scope.id,body.plan,scope.currency,body.amount_minor,body.allowance,body.state,start,end,body.grace_days,body.cost_limit_usd??null]);
    } else {
      const result = await db.query(`insert into mori_private.subscription_payments
        (tenant_id,period_start,reference,amount_minor,currency,actor_id)
        select tenant_id,period_start,$2,$3,currency,$4 from mori_private.subscriptions
        where tenant_id=$1 and state<>'pending' on conflict do nothing`,
        [scope.id,body.reference,body.amount_minor,employee.user_id]);
      if (!result.rowCount) throw new HttpError(409,"Activate the plan and use a unique payment reference.");
    }
    await activity(db,employee,"subscription."+body.action,scope.id);
  });
}

export async function agencyAction(request:Request) {
  const {id:userId}=await getUser(request);
  const actor = await findEmployee(userId);
  const body = actions.parse(await request.json());
  if (body.action==="create") return provision(actor ?? deny(),body.name,body.operation);
  if (body.action==="employee") return inviteEmployee(actor ?? deny(),body);
  if(body.action==="suspend"){
    if(!actor || actor.role!=="head" || actor.user_id===body.userId) deny();
    const changed=await pool.query(`update mori_private.employees set suspended_at=now()
      where user_id=$1 and org_id=$2 and role<>'head' and ($3 or suspended_at is not null) returning user_id`,[body.userId,actor.org_id,body.suspended]);
    if(!changed.rowCount) deny();
    // Block the login on the primary before removing all grants, even on retry.
    {
      await pool.query("delete from mori_private.facebook_candidates where user_id=$1",[body.userId]);
      const clients=await pool.query("select tenant_id from mori_private.clients where org_id=$1",[actor.org_id]);
      for(const {tenant_id:id} of clients.rows){
        await onShard(await workspaceShard(id),()=>transaction(async db=>{
          await db.query("update mori_contacts set assigned_to=null where tenant_id=$1 and assigned_to=$2",[id,body.userId]);
          await db.query("delete from mori_memberships where tenant_id=$1 and user_id=$2 and role in ('admin','member')",[id,body.userId]);
        }));
        await refreshMembershipRoutes(id);
      }
    }
    if(!body.suspended) await pool.query("update mori_private.employees set suspended_at=null where user_id=$1 and org_id=$2 and role<>'head'",[body.userId,actor.org_id]);
    await activity(pool,actor,body.suspended?"employee.suspended":"employee.restored");
    return {ok:true};
  }
  const id = body.action==="archive" ? body.id : z.uuid().parse(request.headers.get("x-tenant-id"));

  if (body.action==="onboard") {
    const {details,submit,revision}=body;
    if (submit && (!details.representative || !details.email || !details.profile.description))
      throw new HttpError(400,"Add a representative, email and business description before submitting.");
    await scoped(id,userId,actor,async db=>{
      const updated = await db.query(`insert into mori_private.onboarding as o(tenant_id,details,submitted_at)
        values ($1,$2,case when $3 then now() end)
        on conflict (tenant_id) do update set details=excluded.details, submitted_at=excluded.submitted_at,
        updated_at=now(),revision=o.revision+1 where o.revision=$4`,[id,JSON.stringify(details),submit,revision]);
      if (!updated.rowCount) throw new HttpError(409,"Someone else edited this draft. Refresh before saving.");
      await audit(db,id,userId,submit?"onboarding.submitted":"onboarding.saved");
    });
    await pool.query(`update mori_private.clients set phase=$2,representative=$3,email=$4,phone=$5
      where tenant_id=$1`, [id,submit?"For review":"Onboarding",details.representative,details.email,details.phone]);
    return {ok:true};
  }
  if (!actor) deny();
  if(body.action==="removeClient"){
    if(actor.role==="member")deny();
    await scoped(id,userId,actor,async db=>{
      const removed=await db.query("delete from mori_memberships where tenant_id=$1 and user_id=$2 and role='client'",[id,body.userId]);
      if(!removed.rowCount) deny();
      await audit(db,id,userId,"client.login_removed",{user_id:body.userId});
    });
    await refreshMembershipRoutes(id);
    return {ok:true};
  }
  if (body.action==="archive") {
    if (actor.role==="member" || (!body.archived && actor.role!=="head")) deny();
    await scoped(id,userId,actor,async db=>{
      await db.query("update mori_tenants set archived_at=case when $2 then now() end where id=$1",[id,body.archived]);
      await audit(db,id,userId,body.archived?"client.archived":"client.restored");
    },true);
    await pool.query("update mori_private.clients set archived_at=case when $2 then now() end where tenant_id=$1",[id,body.archived]);
    return {ok:true};
  }
  if (body.action==="invite") {
    await scoped(id,userId,actor,async()=>true);
    const person = await identity(body.email,body.name);
    if ((await pool.query("select 1 from mori_private.employees where user_id=$1",[person.id])).rowCount) deny();
    if (!person.invited && (await listWorkspaces(person.id)).length)
      throw new HttpError(409,"This login already belongs to a business.");
    await scoped(id,userId,actor,async db=>{
      await recordIdentity(db,person.id);
      const result = await db.query(`insert into mori_memberships(tenant_id,user_id,role,name,email)
        values ($1,$2,'client',$3,$4) on conflict do nothing`, [id,person.id,body.name,body.email]);
      if (!result.rowCount) throw new HttpError(409,"This login has already been assigned.");
      await audit(db,id,userId,"client.invited",{user_id:person.id});
    });
    await refreshMembershipRoutes(id);
    return {invited:person.invited};
  }
  if (body.action==="assign") {
    const target = await findEmployee(body.userId);
    await scoped(id,userId,actor,(db,scope)=>assign(db,scope,actor,target ?? deny(),body));
    await refreshMembershipRoutes(id);
  } else {
    const scope = await scoped(id,userId,actor,async(_,scope)=>scope);
    await billing(actor,scope,body);
  }
  return {ok:true};
}

export async function agencyOverview(request:Request):Promise<AgencyView> {
  const {id:userId}=await getUser(request);
  const employee=await findEmployee(userId);
  const id = request.headers.get("x-tenant-id");
  const view: AgencyView = {employee,leads:[],employees:[],current:null};
  if (employee) {
    const allowed=employee.role==="head" ? null : (await listWorkspaces(userId))
      .filter(w=>w.role===employee.role).map(w=>w.id);
    view.leads=(await pool.query(`select c.tenant_id as id,c.name,c.phase,c.representative,c.email,c.phone,c.archived_at,
      to_jsonb(s) as subscription from mori_private.clients c
      left join mori_private.subscriptions s using(tenant_id)
      where c.org_id=$1 and ($2::uuid[] is null or (c.tenant_id=any($2) and c.archived_at is null))
      order by c.archived_at nulls first,c.created_at desc`, [employee.org_id,allowed])).rows;
    if (employee.role!=="member") view.employees=(await pool.query(`
      select user_id,org_id,role,name,email,leader_id,suspended_at from mori_private.employees where org_id=$1
        and ($2='head' or leader_id=$3) order by name`,
      [employee.org_id,employee.role,userId])).rows;
  }
  if (!id) return view;
  z.uuid().parse(id);
  // Do not query the private lead directory for standalone legacy workspaces.
  if (!view.leads.some(lead=>lead.id===id) && employee) return view;
  const subscription = (await pool.query<Subscription>("select * from mori_private.subscriptions where tenant_id=$1",[id])).rows[0] ?? null;
  view.current=await scoped(id,userId,employee,async(db,scope)=>{
    const onboarding = (await db.query("select * from mori_private.onboarding where tenant_id=$1",[id])).rows[0];
    const manager = scope.role==="head" || scope.role==="admin";
    const resources=(await db.query(`select r.id,r.name,r.type,r.status,r.currency,r.timezone
      from mori_resources r where r.tenant_id=$1 and ($2<>'client' or r.type='page') and ($2 in ('head','client') or exists
      (select 1 from mori_assignments a where a.tenant_id=$1 and a.user_id=$3 and a.resource_id=r.id))
      order by r.name`,[id,scope.role,userId])).rows;
    const ids=resources.map(r=>r.id);
    const members=manager ? (await db.query(`select m.name,m.email,m.user_id,m.role,
      coalesce(array_agg(a.resource_id) filter(where a.resource_id is not null),'{}') as assignments
      from mori_memberships m left join mori_assignments a on a.tenant_id=m.tenant_id and a.user_id=m.user_id
      and a.resource_id=any($2::text[]) where m.tenant_id=$1 and (m.role='client' or m.user_id=any($3::uuid[]))
      group by m.user_id,m.name,m.email,m.role`,[id,ids,view.employees.map(e=>e.user_id)])).rows : [];
    const thisMonth=DateTime.now().setZone(scope.timezone).startOf("month");
    const period=subscription && !["pending","cancelled"].includes(subscription.state) ? subscription : null;
    const usageStart=period?.period_start ?? thisMonth.toUTC().toISO()!;
    const usageEnd=period?.period_end ?? thisMonth.plus({months:1}).toUTC().toISO()!;
    const usage=(await db.query(`select (u.created_at at time zone $7)::date as day,
      u.provider,u.model,u.purpose,coalesce(r.name,'Unassigned') as page,
      count(*)::int as calls, sum(u.input_tokens)::bigint as input,sum(u.output_tokens)::bigint as output,
      case when $5 then sum(u.cost_usd) end as cost,
      count(*) filter(where u.cost_usd is null)::int as unpriced,
      count(*) filter(where u.input_tokens is null or u.output_tokens is null)::int as unmetered
      from mori_private.ai_usage_events u left join mori_resources r on r.tenant_id=u.tenant_id and r.id=u.page_id
      where u.tenant_id=$1 and (u.page_id=any($2::text[]) or $6)
      and u.created_at >= $3 and u.created_at < $4
      group by day,u.page_id,r.name,u.provider,u.model,u.purpose order by day desc,calls desc`,
      [id,ids,usageStart,usageEnd,scope.role!=="client",["client","head"].includes(scope.role),scope.timezone])).rows;
    return {...scope,details:onboardingSchema.parse(onboarding?.details??{profile:{}}),
      revision:onboarding?.revision??0,submitted_at:onboarding?.submitted_at??null,
      members,resources,subscription:scope.role==="client" && subscription ? {...subscription,cost_limit_usd:null}:subscription,payments:[],usage,usageStart,usageEnd};
  });
  if (view.current.role!=="member") view.current.payments=(await pool.query(`select reference,amount_minor,currency,paid_at,period_start
    from mori_private.subscription_payments where tenant_id=$1 order by paid_at desc`,[id])).rows;
  return view;
}
