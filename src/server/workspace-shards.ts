import {
  currentShard, onShard, shards, transaction, type DB, type Shard,
} from "./db";
import { capacity, growthForecast, limits, selectShard, ShardUnavailable } from "./shard-limits";
import { encrypt, decrypt } from "./crypto";

async function verifyIdentity(shard: Shard) {
  const { rows: [storage] } = await shard.pool.query(
    "select shard_id,quota_bytes,stop_bytes,accept_new,verified_backup_at from mori_private.storage",
  );
  if (storage?.shard_id !== shard.id) throw new ShardUnavailable();
  return { ...limits(storage.quota_bytes, storage.stop_bytes), accept_new: storage.accept_new,
    verifiedBackupAt: storage.verified_backup_at as string | null };
}

export async function observeStorage(shard: Shard) {
  await verifyIdentity(shard);
  try {
    await shard.pool.query(`insert into mori_private.storage_samples(bytes)
      select pg_database_size(current_database()) where not exists(
        select 1 from mori_private.storage_samples where sample_day=(now() at time zone 'UTC')::date
      ) on conflict do nothing`);
    await shard.pool.query("delete from mori_private.storage_samples where sample_day<(now() at time zone 'UTC')::date-90");
  } catch {
    // Never interrupt a worker solely because metrics could not be recorded.
    console.warn("Storage observation unavailable:", shard.id);
  }
}

export async function measureShard(shard: Shard) {
  const bounds = await verifyIdentity(shard);
  const { rows: [row] } = await shard.pool.query<{
    bytes: number; tenants: number; readonly: boolean; failed: number; tracked: boolean;
  }>(`select pg_database_size(current_database()) as bytes,
      (select count(*) from mori_tenants t where not exists
        (select 1 from mori_private.retired_tenants old where old.tenant_id=t.id)) as tenants,
      (select count(*) from mori_webhook_events where status='failed') as failed,
      to_regclass('public.mori_migrations') is not null as tracked,
      current_setting('transaction_read_only')::boolean as readonly`);
  const state = capacity(row.bytes, bounds.quota, bounds.stop);
  const { rows: [earliest] } = await shard.pool.query(
    `select bytes,(now() at time zone 'UTC')::date-sample_day as days from mori_private.storage_samples
     where sample_day >= (now() at time zone 'UTC')::date-14 order by sample_day limit 1`,
  );
  const forecast = growthForecast(row.bytes,bounds.stop,earliest);
  const migration = row.tracked ? (await shard.pool.query(
    "select max(name) as name from public.mori_migrations",
  )).rows[0].name as string | null : null;
  return { ...row, ...bounds, state, forecast, migration, id: shard.id, installed: true, shard };
}

export async function checkWritable(db: DB) {
  const { rows: [row] } = await db.query(
    "select public.mori_storage_blocked() or current_setting('transaction_read_only')::boolean as blocked",
  );
  if (!row || row.blocked) throw new ShardUnavailable();
}

export async function checkedShards() {
  const checks = await Promise.allSettled(shards.map(observeStorage));
  const available = shards.filter((_, i) => checks[i].status === "fulfilled");
  if (!available.length) throw new ShardUnavailable();
  if (available.length < shards.length)
    console.warn("Unavailable databases skipped:", shards.filter(s => !available.includes(s)).map(s => s.id));
  return available;
}

export function shardById(id: string) {
  const shard = shards.find(s => s.id === id);
  if (!shard) throw new ShardUnavailable();
  return shard;
}

// No server-supplied tenant identifier is ever used as a connection string.
// An unreachable database must never result in a fallback to a different owner.
export async function workspaceShard(tenantId: string) {
  const { rows: [route] } = await shards[0].pool.query(
    "select shard_id from mori_private.tenant_routes where tenant_id=$1 and status='active'", [tenantId],
  );
  if (!route) throw new ShardUnavailable();
  const owner = shardById(route.shard_id);
  await verifyIdentity(owner);
  return owner;
}

export async function listWorkspaces(userId: string) {
  const { rows: owners } = await shards[0].pool.query(
    `select t.tenant_id,t.shard_id from mori_private.membership_routes m
     join mori_private.tenant_routes t using(tenant_id) where m.user_id=$1 and t.status='active'`,
    [userId],
  );
  if (!owners.length) return [];
  const directory = new Map(owners.map(r => [r.tenant_id, r.shard_id]));
  const relevant = shards.filter(s => owners.some(o => o.shard_id === s.id));
  const lists = await Promise.allSettled(relevant.map(shard => onShard(shard, async () => {
    await verifyIdentity(shard);
    const { rows } = await transaction(db => db.query<{
      id: string; name: string; role: string; created_at: string;
    }>(`select t.id,t.name,m.role,t.created_at from mori_tenants t
        join mori_memberships m on m.tenant_id=t.id where m.user_id=$1 and t.archived_at is null`, [userId]), userId);
    return rows.map(row => ({ ...row, shardId: shard.id }));
  })));
  if (lists.every(item => item.status === "rejected")) throw new ShardUnavailable();
  const rows = lists.flatMap(item => item.status === "fulfilled" ? item.value : []);
  return rows.filter(row => directory.get(row.id) === row.shardId)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map(({ id, name, role }) => ({ id, name, role }));
}

// This is a discovery index only. Every listed grant is checked again by the
// owning shard inside an authenticated transaction, including after revocation.
export async function refreshMembershipRoutes(tenantId: string) {
  const shard = await workspaceShard(tenantId);
  if (shard.id === "primary") return;
  await onShard(shards[0], () => transaction(async db => {
    await db.query("select tenant_id from mori_private.tenant_routes where tenant_id=$1 for update", [tenantId]);
    const result = await shard.pool.query("select user_id from mori_memberships where tenant_id=$1", [tenantId]);
    await db.query("delete from mori_private.membership_routes where tenant_id=$1", [tenantId]);
    await db.query("insert into mori_private.membership_routes(tenant_id,user_id) select $1,unnest($2::uuid[])",
      [tenantId,result.rows.map(r => r.user_id)]);
  }));
}

export async function recordIdentity(db: DB, userId: string) {
  if (currentShard().id !== "primary")
    await db.query("insert into mori_private.identities(id) values ($1) on conflict do nothing", [userId]);
}

export async function createWorkspace<T extends string | { id: string }>(userId: string, create: (db: DB) => Promise<T>) {
  const results = await Promise.allSettled(shards.map(measureShard));
  const { shard } = selectShard(results.flatMap(item =>
    item.status === "fulfilled" && !item.value.readonly ? [item.value] : []));
  const result = await onShard(shard, () => transaction(async db => {
    await db.query("select pg_advisory_xact_lock(hashtext('mori_workspace_create'))");
    const { rows: [allowed] } = await db.query(`select 1 from mori_private.storage where shard_id=$1 and accept_new
      and pg_database_size(current_database()) < least(stop_bytes,quota_bytes*8/10) for share`, [shard.id]);
    if (!allowed) throw new ShardUnavailable();
    await recordIdentity(db, userId);
    return create(db);
  }));
  // Local registrations are atomic via trigger. For a secondary, a failure here
  // leaves the new workspace inaccessible until the directory repair command runs.
  if (shard.id !== "primary") {
    const id = typeof result === "string" ? result : result.id;
    await shards[0].pool.query("insert into mori_private.tenant_routes(tenant_id,shard_id) values($1,$2)",
      [id, shard.id]);
    await refreshMembershipRoutes(id);
  }
  return result;
}

// Reserve before touching the Page subscription. If the worker crashes between
// commits, the same tenant may retry. No other tenant may claim a reserved ID.
export async function withPageLock(pageId: string, run: () => Promise<void>) {
  const origin = currentShard();
  await onShard(shards[0], () => transaction(async lock => {
    const {rows:[row]} = await lock.query("select pg_try_advisory_xact_lock(hashtext($1)) as ok", ["mori_page:" + pageId]);
    if (!row.ok) throw new ShardUnavailable();
    await onShard(origin,run);
  }));
}

export async function withPageClaim(pageId: string, tenantId: string, save: (since?: string | null) => Promise<void>) {
  await withPageLock(pageId, () => claimPage(pageId,tenantId,save));
}

async function claimPage(pageId: string, tenantId: string, save: (since?: string | null) => Promise<void>) {
  const primary = shards[0].pool;
  const target = currentShard();
  const claim = await primary.query(
    `insert into mori_private.page_routes(page_id,tenant_id)
       select $1,tenant_id from mori_private.tenant_routes
       where tenant_id=$2 and shard_id=$3 and status='active'
       on conflict(page_id) do update set tenant_id=excluded.tenant_id
       where page_routes.tenant_id=excluded.tenant_id returning transferred_at`,
    [pageId, tenantId, target.id],
  );
  if (!claim.rowCount) throw Object.assign(new Error("Page already assigned"), { code: "23505" });
  await save(claim.rows[0].transferred_at);
  const saved = await primary.query(
    "update mori_private.page_routes set active=true where page_id=$1 and tenant_id=$2",
    [pageId, tenantId],
  );
  if (!saved.rowCount) throw new ShardUnavailable();
}

type PageEvent = { object: "page"; entry: { id: string }[] };
type PageRoute = { page_id: string; tenant_id: string; shard_id: string; status: string; active: boolean };

export function splitDelivery(payload: PageEvent, routes: PageRoute[]) {
  const lookup = new Map(routes.map(row => [row.page_id, row]));
  if (lookup.size !== routes.length) throw new ShardUnavailable();
  const groups = new Map<string, { route: PageRoute; payload: PageEvent }>();
  for (const entry of payload.entry) {
    const route = lookup.get(entry.id);
    if (!route) throw new ShardUnavailable();
    const group = groups.get(route.tenant_id) ?? { route, payload: { ...payload, entry: [] } };
    if (group.route.shard_id !== route.shard_id) throw new ShardUnavailable();
    if (!route.active || route.status !== "active")
      group.route = { ...route, active: false };
    group.payload.entry.push(entry);
    groups.set(route.tenant_id, group);
  }
  return [...groups.values()];
}

async function deliver(shard: Shard, id: string, payload: PageEvent) {
  await checkWritable(shard.pool);
  await shard.pool.query(
    "insert into mori_webhook_events (id,payload) values ($1,$2) on conflict (id) do nothing",
    [id, JSON.stringify(payload)],
  );
}

async function resolveDelivery(payload: PageEvent) {
  const { rows } = await shards[0].pool.query<PageRoute>(
    `select p.page_id,p.tenant_id,p.active,t.shard_id,t.status from mori_private.page_routes p
     join mori_private.tenant_routes t using(tenant_id) where p.page_id=any($1::text[])`,
    [payload.entry.map(e => e.id)],
  );
  return splitDelivery(payload, rows);
}

async function sendToOwner(id: string, route: PageRoute, payload: PageEvent) {
  if (!route.active || route.status !== "active") throw new ShardUnavailable();
  const shard = shardById(route.shard_id);
  await verifyIdentity(shard);
  await deliver(shard, id, payload);
}

export async function queueWebhook(id: string, payload: PageEvent) {
  const groups = await resolveDelivery(payload);
  for (const group of groups) {
    const key = groups.length === 1 ? id : id + ":" + group.route.tenant_id;
    try {
      await sendToOwner(key, group.route, group.payload);
    } catch {
      // Replays keep a stable id. Only acknowledge after a durable write.
      await shards[0].pool.query(
        `insert into mori_private.webhook_backlog(id,tenant_id,payload_encrypted)
          values ($1,$2,$3) on conflict(id) do nothing`,
        [key, group.route.tenant_id, encrypt(JSON.stringify(group.payload))],
      );
    }
  }
}

export async function flushWebhookBacklog(deadline=Infinity) {
  const primary = shards[0].pool;
  await primary.query("delete from mori_private.facebook_candidates where expires_at<=now()");
  const { rows } = await primary.query(
    `select id,tenant_id,payload_encrypted from mori_private.webhook_backlog
      where retry_at<=now() order by retry_at limit 20`,
  );
  for (const job of rows) {
    if(Date.now()>=deadline)break;
    try {
      const payload = JSON.parse(decrypt(job.payload_encrypted)) as PageEvent;
      const groups = await resolveDelivery(payload);
      if (groups.length !== 1 || groups[0].route.tenant_id !== job.tenant_id) throw new ShardUnavailable();
      await sendToOwner(job.id, groups[0].route, payload);
      await primary.query("delete from mori_private.webhook_backlog where id=$1", [job.id]);
    } catch {
      await primary.query(`update mori_private.webhook_backlog set attempts=attempts+1,
        retry_at=now()+interval '1 minute'*least(60,power(2,least(attempts,6))) where id=$1`, [job.id]);
    }
  }
}
