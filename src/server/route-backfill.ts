import { onShard, shards, transaction } from "./db";
import { measureShard } from "./workspace-shards";

// Maintenance only. Stop writes and workers while comparing databases.
// A missing, duplicate, or conflicting route must never silently change ownership.
export async function backfillRoutes(apply = false) {
  const clients = new Map<string,string>();
  const memberships: {tenant_id:string; user_id:string}[]=[];
  const pages = new Map<string,{ owner: string; active: boolean }>();
  for (const shard of shards) {
    await measureShard(shard);
    const inventory = await shard.pool.query(
      `select t.id,r.id as page,r.status from mori_tenants t
       left join mori_resources r on r.tenant_id=t.id and r.type='page' and r.status<>'transferred'
       where not exists(select 1 from mori_private.retired_tenants old where old.tenant_id=t.id)`,
    );
    memberships.push(...(await shard.pool.query(`select tenant_id,user_id from mori_memberships m where
      not exists(select 1 from mori_private.retired_tenants old where old.tenant_id=m.tenant_id)`)).rows);
    for (const row of inventory.rows) {
      if (clients.has(row.id) && clients.get(row.id) !== shard.id) throw new Error("Ambiguous client ownership.");
      clients.set(row.id,shard.id);
      if (!row.page) continue;
      if (pages.has(row.page)) throw new Error("Ambiguous Page ownership.");
      pages.set(row.page,{ owner: row.id, active: row.status === "connected" });
    }
  }
  return onShard(shards[0], () => transaction(async db => {
    await db.query("lock table mori_private.tenant_routes, mori_private.page_routes in share row exclusive mode");
    const existing = await db.query("select * from mori_private.tenant_routes");
    const registered = await db.query("select * from mori_private.page_routes");
    for (const r of existing.rows) {
      if (r.status !== "active" || clients.get(r.tenant_id) !== r.shard_id)
        throw new Error("Frozen, misplaced or missing client. Resolve before importing.");
      clients.delete(r.tenant_id);
    }
    for (const r of registered.rows) {
      const page = pages.get(r.page_id);
      if (!page && !r.active) continue;
      if (!page || page.owner !== r.tenant_id) throw new Error("Conflicting Page. Resolve before importing.");
      if (page.active === r.active) pages.delete(r.page_id);
    }
    const actual=new Set((await db.query("select user_id,tenant_id from mori_private.membership_routes")).rows.map(m=>m.tenant_id+":"+m.user_id));
    let missing=0;
    for(const m of memberships)if(!actual.delete(m.tenant_id+":"+m.user_id))missing++;
    const membershipDifferences=missing+actual.size;
    if (apply) {
      for (const [id,shard] of clients) await db.query(
        "insert into mori_private.tenant_routes(tenant_id,shard_id) values($1,$2)", [id,shard],
      );
      await db.query("delete from mori_private.membership_routes");
      await db.query(`insert into mori_private.membership_routes(user_id,tenant_id)
        select user_id,tenant_id from jsonb_to_recordset($1) as members(tenant_id uuid,user_id uuid)`,
        [JSON.stringify(memberships)]);
      for (const [id,page] of pages) await db.query(
        `insert into mori_private.page_routes(page_id,tenant_id,active) values($1,$2,$3)
         on conflict(page_id) do update set active=excluded.active`, [id,page.owner,page.active],
      );
    }
    return { apply, clients: clients.size, pages: pages.size, membershipDifferences };
  }));
}
