import { z } from "zod";
import { api, HttpError } from "@/server/auth";
import { audit, pool, shards, onShard, transaction, type DB } from "@/server/db";
import { facebookActor, requireFacebookEmployee } from "@/server/facebook-access";
import { graph, graphPages } from "@/server/facebook";
import { facebookPageFields } from "@/server/facebook-oauth";
import { workspaceShard, measureShard, withPageClaim, withPageLock } from "@/server/workspace-shards";
import { decrypt } from "@/server/crypto";
import { facebookConnectionIssues as issues } from "@/lib/facebook-connection";

// A transfer conveys only the right to reconnect. The original credentials,
// bot, inbox and customer data are never copied into another business.
export function PATCH(request: Request) {
  return api(async () => {
    const actor = await facebookActor(request);
    const { tenantId, userId, orgId } = actor;
    if (!tenantId || actor.role !== "head") throw new HttpError(403, "Only the Head can transfer a Page.");
    const { pageId, destination } = z.strictObject({
      pageId:z.string().min(1).max(255),destination:z.uuid(),
    }).parse(await request.json());
    if (destination === tenantId) throw new HttpError(400, "Choose another client.");
    await requireFacebookEmployee(userId,destination,orgId);
    const source = await workspaceShard(tenantId);
    const target = await workspaceShard(destination);
    await withPageLock(pageId,async () => {
      const valid = await pool.query(
        "select 1 from mori_private.page_routes where page_id=$1 and tenant_id=$2", [pageId,tenantId],
      );
      if (!valid.rowCount) throw new HttpError(409, "Page ownership changed.");
      const targetReady = await target.pool.query(
        `select 1 from mori_memberships m where m.user_id=$1 and m.role='head' and m.tenant_id=$2
         and not exists(select 1 from mori_resources where tenant_id=$2 and id=$3)`, [userId,destination,pageId],
      );
      if (!targetReady.rowCount) throw new HttpError(409, "Choose a client with no existing Page history.");
      await onShard(source, () => transaction(async db => {
        const prior = await db.query(
          `select r.status from mori_resources r join mori_memberships m on m.tenant_id=r.tenant_id
           where r.tenant_id=$1 and r.id=$2 and r.type='page' and m.user_id=$3 and m.role='head' for update of r,m`,
          [tenantId,pageId,userId],
        );
        if (!prior.rowCount) throw new HttpError(403, "Original Page access required.");
        await db.query(
          `update mori_resources set status='transferred', token_encrypted='',updated_at=now()
           where tenant_id=$1 and id=$2`, [tenantId,pageId],
        );
        await db.query(
          `update mori_touchpoints p set status='cancelled',reason='Page transferred'
           from mori_contacts c where c.tenant_id=$1 and c.page_id=$2 and p.tenant_id=c.tenant_id
           and p.contact_id=c.id and p.status='scheduled'`, [tenantId,pageId],
        );
        await audit(db,tenantId,userId,"facebook.page_transferred",{page_id:pageId,destination});
      }));
      // If the control database is unavailable the old bot stays offline.
      // Repeating the same action under the lock completes the directory update.
      const saved = await pool.query(
        `update mori_private.page_routes set tenant_id=$3,active=false,transferred_at=now()
         where page_id=$1 and tenant_id=$2`, [pageId,tenantId,destination],
      );
      if (!saved.rowCount) throw new HttpError(409, "Page ownership changed.");
    });
    return { transferred:true };
  });
}

type Actor = Awaited<ReturnType<typeof facebookActor>>;
type Candidate = {
  id: string; facebook_id: string; kind: "page" | "ad_account"; name: string;
  token_encrypted: string; currency: string | null; timezone: string | null;
};

async function health() {
  const [stats, pending] = await Promise.all([
    Promise.all(shards.map(async shard => {
      try {
        const info = await measureShard(shard);
        const {rows:[queue]}=await shard.pool.query(`select
          (select completed_at from mori_private.worker_health where job='due') as last_tick,
          (select count(*) from mori_webhook_events where status in ('pending','processing')) as incoming,
          (select count(*) from mori_private.reply_jobs where status='failed') as failed_replies,
          (select count(*) from mori_private.reply_jobs where status='pending') as waiting_replies,
          (select min(created_at) from mori_private.reply_jobs where status='pending') as oldest_reply`);
        return {
          id: shard.id, queue, quota: info.quota, used: info.bytes, tenants: info.tenants,
          state: info.readonly ? "read only" : info.state,
          failed: info.failed, connections: shard.pool.totalCount, waiting: shard.pool.waitingCount,
          forecast: info.forecast, backup: info.verifiedBackupAt, migration: info.migration,
          accepting: !info.readonly && info.accept_new && info.bytes < info.place,
        };
      } catch {
        return { id: shard.id, state: "unavailable" };
      }
    })),
    pool.query("select count(*) as count from mori_private.webhook_backlog"),
  ]);
  return { stats, pending: pending.rows[0].count };
}

export function GET(request: Request) {
  return api(async () => {
    const actor = await facebookActor(request);
    const { tenantId, orgId, userId } = actor;
    const available = await pool.query(
      `select c.id,c.kind,c.name,c.facebook_id,c.expires_at,
        coalesce(r.active,false) as refresh
       from mori_private.facebook_candidates c
       left join mori_private.page_routes r on r.page_id=c.facebook_id and c.kind='page'
       where c.org_id=$1 and c.user_id=$2 and c.expires_at>now()
       and (r.page_id is null or r.tenant_id=$3) order by c.kind desc,c.name`,
      [orgId,userId,tenantId],
    );
    const linked = tenantId ? (await (await workspaceShard(tenantId)).pool.query(
      `select r.id,r.name,r.type,r.status,r.updated_at,by_user.name as connected_by
       from mori_resources r
       join mori_memberships m on m.tenant_id=r.tenant_id and m.user_id=$2
       left join mori_memberships by_user on by_user.tenant_id=r.tenant_id and by_user.user_id=r.connected_by
       where r.tenant_id=$1 and (m.role='head' or exists(
         select 1 from mori_assignments a where a.tenant_id=m.tenant_id and a.user_id=m.user_id and a.resource_id=r.id))
       order by r.name`, [tenantId,userId],
    )).rows : [];
    const ids = new Set(linked.map(r => r.id));
    const transferable = actor.role === "head" && tenantId ? new Set((await pool.query(
      "select page_id from mori_private.page_routes where tenant_id=$1", [tenantId],
    )).rows.map(r => r.page_id)) : new Set<string>();
    return {
      available: available.rows.filter(c => !c.refresh || ids.has(c.facebook_id)),
      linked: linked.map(asset => ({...asset, canTransfer: transferable.has(asset.id)})),
      health: actor.role === "head" ? await health() : null,
      destinations: actor.role === "head" && tenantId ? (await pool.query(
        "select tenant_id as id,name from mori_private.clients where org_id=$1 and tenant_id<>$2 and archived_at is null order by name",
        [orgId,tenantId],
      )).rows : [],
    };
  });
}

async function checkAssignment(db: DB, actor: Actor, candidate: Candidate) {
  const { rows: [permitted] } = await db.query(
    `select m.role from mori_memberships m join mori_tenants t on t.id=m.tenant_id
      where t.archived_at is null and m.tenant_id=$1 and m.user_id=$2
      and m.role in ('head','admin','member') for share of m,t`,
    [actor.tenantId,actor.userId],
  );
  if (!permitted) throw new HttpError(403, "You are no longer assigned to this client.");
  const previous = await db.query(
    "select type,status from mori_resources where tenant_id=$1 and id=$2 for update",
    [actor.tenantId,candidate.facebook_id],
  );
  if (!previous.rowCount) return;
  if (previous.rows[0].status === "transferred") throw new HttpError(409, "This client retains historical access only.");
  if (previous.rows[0].type !== candidate.kind) throw new HttpError(409, "Resource type conflict.");
  if (permitted.role === "head" && actor.role === "head") return;
  const grant = await db.query(
    "select 1 from mori_assignments where tenant_id=$1 and user_id=$2 and resource_id=$3 for share",
    [actor.tenantId,actor.userId,candidate.facebook_id],
  );
  if (!grant.rowCount) throw new HttpError(403, "Ask the Head for access to this resource.");
}

async function subscribe(item: Candidate) {
  const pageToken = decrypt(item.token_encrypted);
  const path = item.facebook_id + "/subscribed_apps";
  const result = await graph<{ success: boolean | string }>(
    path, pageToken, { subscribed_fields: facebookPageFields.join(",") }, "POST",
  );
  if (result.success !== true && result.success !== "true") throw new HttpError(502, issues.page_subscription);
  const apps = await graphPages<{ id: string; subscribed_fields?: string[] }>(
    path, pageToken, { fields: "id,subscribed_fields" },
  );
  const app = apps.find(app => app.id === process.env.FACEBOOK_APP_ID);
  if (!app || !facebookPageFields.every(field => app.subscribed_fields?.includes(field)))
    throw new HttpError(502, issues.page_verification);
}

export function POST(request: Request) {
  return api(async () => {
    const actor = await facebookActor(request);
    const { tenantId, orgId, userId } = actor;
    if (!tenantId) throw new HttpError(400, "Select a client before assigning a Page.");
    const { candidateId } = z.strictObject({ candidateId: z.uuid() }).parse(await request.json());
    const target = await workspaceShard(tenantId);
    const { rows: [item] } = await pool.query<Candidate>(
      "select * from mori_private.facebook_candidates where id=$1 and user_id=$2 and org_id=$3 and expires_at>now()",
      [candidateId,userId,orgId],
    );
    if (!item) throw new HttpError(404, "This selection expired. Connect Facebook again.");
    const page = item.kind === "page";
    const save = async (since?: string | null) => {
      if (page) await subscribe(item);
      await requireFacebookEmployee(userId, tenantId, orgId);
      const valid = await pool.query(
        "select 1 from mori_private.facebook_candidates where id=$1 and user_id=$2 and org_id=$3 and expires_at>now()",
        [candidateId,userId,orgId],
      );
      if (!valid.rowCount) throw new HttpError(409, "Facebook choices changed. Reload and try again.");
      await transaction(async db => {
        await db.query("select pg_advisory_xact_lock(hashtext($1))", ["asset:" + item.facebook_id]);
        await checkAssignment(db,actor,item);
        await db.query(
          `insert into mori_resources(tenant_id,id,type,name,token_encrypted,connected_by,currency,timezone,connected_since)
           values($1,$2,$3,$4,$5,$6,$7,$8,$9)
           on conflict(tenant_id,id) do update set name=excluded.name,token_encrypted=excluded.token_encrypted,
            connected_by=excluded.connected_by,status='connected',currency=excluded.currency,timezone=excluded.timezone,updated_at=now()`,
          [tenantId,item.facebook_id,item.kind,item.name,item.token_encrypted,userId,item.currency,item.timezone,since ?? null],
        );
        await db.query(
          "insert into mori_assignments(tenant_id,user_id,resource_id) values ($1,$2,$3) on conflict do nothing",
          [tenantId,userId,item.facebook_id],
        );
        await audit(db,tenantId,userId,page ? "facebook.page_connected" : "facebook.ad_account_connected",
          { resource_id: item.facebook_id });
      });
    };
    await onShard(target, async () => {
      await transaction(db => checkAssignment(db,actor,item));
      if (!page) return save();
      try { await withPageClaim(item.facebook_id,tenantId,save); }
      catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "23505")
          throw new HttpError(409, issues.page_conflict);
        throw error;
      }
    });
    await pool.query("delete from mori_private.facebook_candidates where id=$1 and user_id=$2", [candidateId,userId]);
    return { assigned: true };
  });
}
