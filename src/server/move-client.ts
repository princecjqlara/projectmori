import { type DB, onShard, shards, transaction } from "./db";
import { measureShard, shardById, workspaceShard } from "./workspace-shards";

// Explicit foreign key order. These are constants, never request-derived SQL.
// Identity keys used only for usage display are regenerated on the target.
const tables = [
  "public.mori_tenants", "public.mori_memberships", "public.mori_resources",
  "public.mori_assignments", "public.mori_ads", "public.mori_spend",
  "public.mori_contacts", "public.mori_contact_shares", "public.mori_messages",
  "public.mori_orders", "public.mori_documents", "public.mori_chunks",
  "public.mori_faqs", "public.mori_touchpoints", "public.mori_audit",
  "public.mori_referrals", "public.mori_sync_idempotency", "public.mori_sync_changes",
  "mori_private.page_bots", "mori_private.bot_versions", "mori_private.bot_posts",
  "mori_private.ai_usage_events", "mori_private.onboarding", "mori_private.ad_observations", "mori_private.ad_sync_state", "mori_private.index_jobs",
];

async function fingerprint(db: DB, table: string, key: string, id: string) {
  const omit = table === "mori_private.ai_usage_events" ? "-'id'" : "";
  const { rows: [row] } = await db.query(`select count(*) n,
      coalesce(sum(hashtextextended((to_jsonb(t)${omit})::text,0)::numeric),0)::text checksum
      from ${table} t where ${key}=$1`, [id]);
  return row;
}

async function copyTable(src: DB, dst: DB, table: string, id: string) {
  const key = table === "public.mori_tenants" ? "id" : "tenant_id";
  const fields = await dst.query(
    `select quote_ident(attname) as field from pg_attribute where attrelid=$1::regclass
     and attnum>0 and not attisdropped and attgenerated='' and (attidentity='' or attname='sequence')
     order by attnum`, [table],
  );
  const columns = fields.rows.map(r => r.field).join(",");
  // Keep only a bounded batch in Node. PostgreSQL's JSON text round trip
  // preserves large integers, timestamps and decimals without JS conversion.
  await src.query(`declare moving no scroll cursor for
    select row_to_json(t)::text body from (select ${columns} from ${table} where ${key}=$1) t`, [id]);
  for (;;) {
    const batch = await src.query("fetch 200 from moving");
    if (!batch.rowCount) break;
    await dst.query(`insert into ${table} (${columns}) overriding system value
      select ${columns} from json_populate_recordset(null::${table},$1::json)`,
      ["[" + batch.rows.map(r => r.body).join(",") + "]"]);
  }
  await src.query("close moving");
  const source = await fingerprint(src,table,key,id);
  const destination = await fingerprint(dst,table,key,id);
  if (source.n !== destination.n || source.checksum !== destination.checksum)
    throw new Error("Copy verification failed.");
  return Number(source.n);
}

// Offline admin command only. Archive the client, drain jobs, back up both
// databases, and stop API, scheduler and workers before passing apply=true.
export async function moveClient(id: string, targetId: string, apply = false) {
  const source = await workspaceShard(id);
  const target = shardById(targetId);
  if (source.id === target.id) throw new Error("Already on that database.");
  const stats = await measureShard(target);
  if (!stats.accept_new || stats.readonly || stats.bytes >= stats.place)
    throw new Error("Destination is not accepting clients.");
  const primary = shards[0].pool;
  const { rows: [account] } = await source.pool.query(
    "select archived_at from mori_tenants where id=$1", [id]);
  if (!account?.archived_at) throw new Error("Archive this client first.");
  if ((await target.pool.query("select 1 from mori_tenants where id=$1",[id])).rowCount)
    throw new Error("Destination already has a copy.");
  if ((await source.pool.query(`select 1 from mori_webhook_events
    where status in ('pending','processing') union all select 1 from mori_private.reply_jobs
    where tenant_id=$1 and status in ('pending','processing') limit 1`,[id])).rowCount ||
    (await primary.query("select 1 from mori_private.webhook_backlog where tenant_id=$1",[id])).rowCount)
    throw new Error("Drain pending events before moving.");
  const report = { from: source.id, to: target.id, apply, rows: 0 };
  if (!apply) return report;
  const { rows: [route] } = await primary.query(
    `update mori_private.tenant_routes set status='frozen',changed_at=now()
     where tenant_id=$1 and status='active' and shard_id=$2 returning epoch`, [id,source.id],
  );
  if (!route) throw new Error("Client routing changed.");
  // A failed or ambiguous commit leaves the client frozen for operator review.
  await onShard(source, () => transaction(async src => {
    await src.query("set local lock_timeout='5s'");
    await src.query("set local timezone='UTC'");
    await src.query("lock table " + tables.join(",") + " in share row exclusive mode");
    if (!(await src.query("select 1 from mori_tenants where id=$1 and archived_at is not null",[id])).rowCount)
      throw new Error("Client became active.");
    await onShard(target, () => transaction(async dst => {
      await dst.query("set local lock_timeout='5s'");
      await dst.query("set local timezone='UTC'");
      // Disable only derived writes during the verified offline copy. Foreign
      // keys, checks and storage guards remain active throughout.
      const derived = await dst.query(
        `select tgrelid::regclass::text as rel,quote_ident(tgname) as name from pg_trigger
         where tgrelid=any($1::regclass[]) and not tgisinternal and tgenabled='O'
         and tgname not in ('mori_guard_growth','mori_identity') order by tgrelid`,[tables],
      );
      for (const t of derived.rows) await dst.query("alter table "+t.rel+" disable trigger "+t.name);
      if (target.id !== "primary") {
        const users = await src.query(`select user_id from mori_memberships where tenant_id=$1
          union select connected_by from mori_resources where tenant_id=$1`,[id]);
        await dst.query("insert into mori_private.identities(id) select unnest($1::uuid[]) on conflict do nothing",
          [users.rows.map(r => r.user_id)]);
      }
      for (const table of tables) report.rows += await copyTable(src,dst,table,id);
      for (const t of derived.rows) await dst.query("alter table "+t.rel+" enable trigger "+t.name);
      await dst.query(`select setval(pg_get_serial_sequence('public.mori_sync_changes','sequence'),
        greatest((select coalesce(max(sequence),1) from mori_sync_changes),
          nextval(pg_get_serial_sequence('public.mori_sync_changes','sequence'))))`);
      if ((await dst.query("select public.mori_storage_blocked() blocked")).rows[0].blocked)
        throw new Error("Destination capacity exceeded.");
    }));
    await src.query("insert into mori_private.retired_tenants(tenant_id) values ($1)",[id]);
  }));
  const switched = await primary.query(
    `update mori_private.tenant_routes set shard_id=$2,status='active',epoch=epoch+1,changed_at=now()
     where tenant_id=$1 and status='frozen' and epoch=$3 and shard_id=$4`,
    [id,target.id,route.epoch,source.id],
  );
  if (!switched.rowCount) throw new Error("Route changed during migration.");
  return report;
}
