import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { config } from "dotenv";
import { contactBucket, planContactShards, type BucketLoad } from "../src/server/contact-shards";

config({ path: ".env.local", quiet: true });

async function main() {
  const { pool } = await import("../src/server/db");
  const db = await pool.connect();
  try {
    await db.query("begin isolation level repeatable read");
    await db.query("set local lock_timeout = '2s'");
    await db.query("set local statement_timeout = '30s'");
    const installed = (await db.query(
      "select to_regclass('mori_private.contact_placement') is not null as installed",
    )).rows[0].installed;
    if (!installed) {
      console.log("Previewing the unapplied sharding migration inside a rollback.");
      await db.query(await readFile("supabase/migrations/202612160001_contact_sharding.sql", "utf8"));
    }
    const parity = await db.query<{tenant: string; contact: string; bucket: number}>(
      "select tenant,contact,mori_private.contact_bucket_v1(tenant,contact) as bucket from unnest($1::uuid[], $2::uuid[]) as ids(tenant,contact)",
      [Array.from({ length: 128 }, () => randomUUID()), Array.from({ length: 128 }, () => randomUUID())],
    );
    for (const row of parity.rows) assert.equal(row.bucket, contactBucket(row.tenant, row.contact));
    const { rows: roles } = await db.query(`
      select has_schema_privilege(role_name,'mori_private','usage') as exposed
      from (values ('anon'),('authenticated')) as roles(role_name)
    `);
    assert.ok(roles.every(r => !r.exposed), "Browser roles have access to placement data.");
    const { rows } = await db.query<BucketLoad>(`
      with load as (
        select bucket,sum(1 + messages + orders + touchpoints) as rows
        from mori_private.contact_load group by bucket
      )
      select p.bucket,p.owner_id as owner,p.epoch,coalesce(load.rows,0)::bigint as rows
      from mori_private.contact_placement p left join load using(bucket)
      where p.phase='stable'
    `);
    const total = (await db.query(`
      select (select count(*) from mori_contacts) + (select count(*) from mori_orders)
        + (select count(*) from mori_messages) + (select count(*) from mori_touchpoints) as n
    `)).rows[0].n;
    assert.equal(rows.reduce((sum, row) => sum + row.rows, 0), total);
    const destinations = process.argv.slice(2).filter(arg => arg !== "--details");
    const plan = planContactShards(rows, destinations.length ? destinations : ["primary", "shard_2"]);
    console.table(plan.shards);
    console.log("Verified UUID parity, private access and row totals.",
      "Buckets to move:", plan.moves.length, "Rows to copy:", plan.moves.reduce((sum, m) => sum + m.rows, 0),
      "Largest bucket:", Math.max(...rows.map(r => r.rows)));
    if (process.argv.includes("--details")) console.log(JSON.stringify(plan.moves));
  } finally {
    try { await db.query("rollback"); }
    finally { db.release(true); await pool.end(); }
  }
}

main().catch(error => {
  console.error("Shard plan failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
});
