import {
  currentShard, onShard, shards, transaction, type DB, type Shard,
} from "./db";
import { capacity, placementBytes, selectShard, ShardUnavailable, stopBytes } from "./shard-limits";

async function verifyIdentity(shard: Shard) {
  const { rows: [storage] } = await shard.pool.query(
    "select shard_id,stop_bytes from mori_private.storage",
  );
  if (storage?.shard_id !== shard.id || storage.stop_bytes !== stopBytes)
    throw new ShardUnavailable();
}

export async function measureShard(shard: Shard) {
  const { rows: [row] } = await shard.pool.query<{
    bytes: number; tenants: number; installed: boolean; readonly: boolean;
  }>(`select pg_database_size(current_database()) as bytes,
      (select count(*) from mori_tenants) as tenants,
      to_regclass('mori_private.storage') is not null as installed,
      current_setting('transaction_read_only')::boolean as readonly`);
  const state = capacity(row.bytes);
  // A single existing primary can run during the additive migration rollout.
  if (row.installed) await verifyIdentity(shard);
  else if (shards.length > 1) throw new ShardUnavailable();
  return { ...row, state, id: shard.id, shard };
}

export async function checkWritable(db: DB, limit = stopBytes) {
  const { rows: [row] } = await db.query(
    "select pg_database_size(current_database()) as bytes, current_setting('transaction_read_only')::boolean as readonly",
  );
  capacity(row.bytes);
  if (row.readonly || row.bytes >= limit) throw new ShardUnavailable();
}

export async function checkedShards() {
  if (shards.length > 1) await Promise.all(shards.map(verifyIdentity));
  return shards;
}

// Existing workspaces never move when URLs are reordered or capacity changes.
// Ambiguous ownership and unreachable databases must not cause a fallback write.
export async function workspaceShard(tenantId: string) {
  if (shards.length === 1) return shards[0];
  const matches = await Promise.all((await checkedShards()).map(async shard => {
    const found = await shard.pool.query("select 1 from mori_tenants where id=$1", [tenantId]);
    return found.rowCount ? shard : undefined;
  }));
  const owners = matches.filter((match): match is Shard => !!match);
  if (owners.length !== 1) throw new ShardUnavailable();
  return owners[0];
}

export async function listWorkspaces(userId: string) {
  const lists = await Promise.all((await checkedShards()).map(shard => onShard(shard, () =>
    transaction(async db => (await db.query<{
      id: string; name: string; role: string; created_at: string;
    }>(`select t.id,t.name,m.role,t.created_at from mori_tenants t
        join mori_memberships m on m.tenant_id=t.id where m.user_id=$1`, [userId])).rows, userId),
  )));
  const rows = lists.flat();
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new ShardUnavailable();
  return rows.sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map(({ id, name, role }) => ({ id, name, role }));
}

export async function recordIdentity(db: DB, userId: string) {
  if (currentShard().id !== "primary")
    await db.query("insert into mori_private.identities(id) values ($1) on conflict do nothing", [userId]);
}

export async function createWorkspace<T>(userId: string, create: (db: DB) => Promise<T>) {
  const sizes = await Promise.all(shards.map(measureShard));
  const { shard } = selectShard(sizes.filter(s => !s.readonly));
  return onShard(shard, () => transaction(async db => {
    await db.query("select pg_advisory_xact_lock(hashtext('mori_workspace_create'))");
    await checkWritable(db, placementBytes);
    await recordIdentity(db, userId);
    return create(db);
  }));
}

// Serialize Page ownership across projects. Hold the primary lock through the
// destination commit. Local unique indexes remain the final same-shard check.
export async function withPageClaim(pageId: string, save: () => Promise<void>) {
  if (shards.length === 1) return save();
  const owner = currentShard();
  return onShard(shards[0], () => transaction(async control => {
    await control.query("select pg_advisory_xact_lock(hashtext($1))", ["mori_page:" + pageId]);
    for (const shard of shards) {
      if (shard === owner) continue;
      const db = shard === shards[0] ? control : shard.pool;
      const conflict = await db.query("select 1 from mori_resources where type='page' and id=$1", [pageId]);
      if (conflict.rowCount) throw Object.assign(new Error("Page already connected"), { code: "23505" });
    }
    return onShard(owner, save);
  }));
}

type PageEvent = { object: "page"; entry: { id: string }[] };

export async function queueWebhook(id: string, payload: PageEvent) {
  const groups = new Map<Shard, PageEvent>();
  if (shards.length === 1) {
    groups.set(shards[0], payload);
  } else {
    const pages = payload.entry.map(entry => entry.id);
    const owners = new Map<string, Shard>();
    for (const shard of await checkedShards()) {
      const { rows } = await shard.pool.query(
        "select id from mori_resources where type='page' and status='connected' and id=any($1::text[])", [pages],
      );
      for (const row of rows) {
        if (owners.has(row.id)) throw new ShardUnavailable();
        owners.set(row.id, shard);
      }
    }
    for (const entry of payload.entry) {
      const destination = owners.get(entry.id);
      if (!destination) throw new ShardUnavailable();
      if (!groups.has(destination)) groups.set(destination, { ...payload, entry: [] });
      groups.get(destination)!.entry.push(entry);
    }
  }
  // On a partial failure, Meta can replay the same id safely on each database.
  for (const [shard, body] of groups) {
    await checkWritable(shard.pool);
    await shard.pool.query(
      "insert into mori_webhook_events (id,payload) values ($1,$2) on conflict (id) do nothing",
      [id, JSON.stringify(body)],
    );
  }
}
