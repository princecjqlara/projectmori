// Integration test for a disposable, loopback-only PostgreSQL cluster.
// No .env files or hosted database connections are used.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";

async function main() {
  const port = Number(process.env.MORI_TEST_PG_PORT);
  assert(Number.isInteger(port) && port > 1024 && port <= 65535,
    "Set MORI_TEST_PG_PORT to a disposable local PostgreSQL port.");
  delete process.env.MORI_SHARD_URLS;
  delete process.env.DATABASE_URL;
  const { shards, onShard, transaction, currentPool, closePools } = await import("../src/server/db");
  const { createWorkspace, listWorkspaces, workspaceShard, queueWebhook,
    withPageClaim, measureShard, checkWritable, flushWebhookBacklog } = await import("../src/server/workspace-shards");
  const { backfillRoutes } = await import("../src/server/route-backfill");
  const { moveClient } = await import("../src/server/move-client");
  process.env.TOKEN_ENCRYPTION_KEY = "12".repeat(32);
  const { runWorkerJob } = await import("../src/server/worker");
  const options = { host: "127.0.0.1", port, user: "postgres", ssl: false };
  const control = new Pool({ ...options, database: "postgres" });
  const databases: string[] = [];
  const roles: string[] = [];
  await closePools();
  shards.length = 0;
  try {
    for (const role of ["anon", "authenticated"]) {
      if ((await control.query("select 1 from pg_roles where rolname=$1", [role])).rowCount) continue;
      await control.query("create role " + role + " nologin");
      roles.push(role);
    }
    for (const id of ["primary", "east"]) {
      const database = "mori_test_" + randomUUID().replaceAll("-", "");
      await control.query("create database " + database);
      databases.push(database);
      const pool = new Pool({ ...options, database });
      shards.push({ id, pool });
      await onShard(shards.at(-1)!, () => transaction(async db => {
        await db.query(`create schema extensions;
          create schema auth;
          create table auth.users (id uuid primary key);
          create function auth.uid() returns uuid language sql stable as $$
            select (current_setting('request.jwt.claims', true)::jsonb->>'sub')::uuid
          $$;`);
        await db.query("select set_config('mori.shard_id',$1,true)", [id]);
        for (const name of (await readdir("supabase/migrations")).sort()) {
          if (!name.endsWith(".sql")) continue;
          const sql = await readFile("supabase/migrations/" + name, "utf8");
          // Embedding search is outside this test. Stock PostgreSQL lacks pgvector.
          await db.query(sql.replace("create extension if not exists vector with schema extensions;", "")
            .replace("extensions.vector(1536)", "real[]"));
        }
      }));
    }

    const [primary, east] = shards;
    const user = randomUUID();
    await primary.pool.query("insert into auth.users values ($1)", [user]);
    for (const shard of shards) {
      const tenant = randomUUID();
      await onShard(shard, () => transaction(async db => {
        if (shard === east) await db.query("insert into mori_private.identities values ($1)", [user]);
        await db.query("insert into mori_tenants(id,name) values ($1,$2)", [tenant, shard.id]);
        await db.query("insert into mori_memberships(tenant_id,user_id,role,name,email) values ($1,$2,'head','Owner','qa@example.invalid')", [tenant, user]);
        await db.query("insert into mori_resources(tenant_id,id,name,type,token_encrypted,connected_by) values ($1,$2,'QA','page','test',$3)", [tenant, shard.id, user]);
      }));
    }
    assert.deepEqual(await backfillRoutes(), { apply: false, clients: 1, pages: 2, membershipDifferences: 1 });
    assert.deepEqual(await backfillRoutes(true), { apply: true, clients: 1, pages: 2, membershipDifferences: 1 });
    assert.deepEqual(await backfillRoutes(), { apply: false, clients: 0, pages: 0, membershipDifferences: 0 });
    const visible = await listWorkspaces(user);
    assert.equal(visible.length, 2);
    assert.deepEqual(await listWorkspaces(randomUUID()), []);
    await Promise.all(visible.map(async row => {
      const shard = await workspaceShard(row.id);
      assert.equal(shard.id, row.name);
      await onShard(shard, () => transaction(async db => {
        await checkWritable(db);
        await db.query("insert into mori_contacts(tenant_id,name) values ($1,$2)", [row.id, row.name]);
        assert.equal(currentPool(), shard.pool);
      }, user));
      assert.deepEqual((await shard.pool.query("select name from mori_contacts")).rows, [{ name: row.name }]);
    }));
    const eastId = visible.find(r => r.name === "east")!.id;
    await assert.rejects(onShard(east, () => withPageClaim("primary", eastId, async () => {})), { code: "23505" });
    const payload = { object: "page" as const, entry: [{ id: "primary" }, { id: "east" }] };
    await east.pool.query("update mori_private.storage set stop_bytes=1");
    await queueWebhook("test", payload);
    await queueWebhook("test", payload);
    assert.equal((await primary.pool.query("select * from mori_private.webhook_backlog")).rowCount, 1);
    assert.equal((await east.pool.query("select * from mori_webhook_events")).rowCount, 0);
    await east.pool.query("update mori_private.storage set stop_bytes=450000000");
    await flushWebhookBacklog();
    assert.equal((await primary.pool.query("select * from mori_private.webhook_backlog")).rowCount, 0);
    await runWorkerJob("webhooks");
    for (const shard of shards)
      assert.deepEqual((await shard.pool.query("select status,payload from mori_webhook_events")).rows,
        [{ status: "done", payload: { object: "page", entry: [{ id: shard.id }] } }]);

    // Force real admission to the secondary, then ensure that a lower limit
    // blocks privileged and authenticated writes while reads and cleanup work.
    await primary.pool.query("create table ballast as select generate_series(1,50000) as n");
    assert((await measureShard(primary)).bytes > (await measureShard(east)).bytes);
    const fresh = randomUUID();
    const tenant = await createWorkspace(fresh, async db => {
      assert.equal(currentPool(), east.pool);
      const { rows } = await db.query("insert into mori_tenants(name) values ('New') returning id");
      await db.query("insert into mori_memberships(tenant_id,user_id,role,name,email) values ($1,$2,'head','New','new@example.invalid')", [rows[0].id, fresh]);
      return rows[0].id;
    });
    assert.equal(await workspaceShard(tenant), east);
    const profile = { hours: "9–5", offerings: [{ name: "Print", pricing: "fixed", price_minor: 12500 }] };
    await onShard(east, () => transaction(async db => {
      const saved = await db.query("update mori_tenants set business_profile=$2 where id=$1 returning business_profile", [tenant, profile]);
      assert.deepEqual(saved.rows[0].business_profile, profile);
    }, fresh));
    await onShard(east, () => transaction(async db => {
      assert.equal((await db.query("select business_profile from mori_tenants where id=$1", [tenant])).rowCount, 0);
    }, user));
    assert.equal((await primary.pool.query("select id from mori_tenants where id=$1", [tenant])).rowCount, 0);
    await east.pool.query("update mori_private.storage set stop_bytes=1");
    await assert.rejects(east.pool.query("insert into mori_tenants(name) values ('Blocked')"), { code: "PM450" });
    await assert.rejects(onShard(east, () => transaction(async db => {
      await db.query("update mori_tenants set name='Blocked' where id=$1", [tenant]);
    }, fresh)), { code: "PM450" });
    assert.equal((await east.pool.query("select name from mori_tenants where id=$1", [tenant])).rows[0].name, "New");
    assert.equal((await east.pool.query("delete from mori_webhook_events")).rowCount, 1);
    await east.pool.query("update mori_private.storage set stop_bytes=450000000");
    await assert.rejects(primary.pool.query("insert into mori_tenants(id,name) values ($1,'Duplicate')", [tenant]));
    await primary.pool.query("update mori_private.tenant_routes set status='frozen' where tenant_id=$1", [tenant]);
    await assert.rejects(workspaceShard(tenant));
    await assert.rejects(measureShard({ ...east, id: "wrong" }));
    const original = visible.find(r => r.name === "primary")!.id;
    await assert.rejects(moveClient(original, "east"));
    await primary.pool.query("update mori_tenants set archived_at=now() where id=$1",[original]);
    assert.equal((await moveClient(original,"east")).apply, false);
    assert((await moveClient(original,"east",true)).rows > 3);
    assert.equal(await workspaceShard(original), east);
    assert.equal((await east.pool.query("select name from mori_contacts where tenant_id=$1",[original])).rows[0].name,"primary");
    assert(!(await listWorkspaces(user)).some(row=>row.id===original));
    await east.pool.query("update mori_tenants set archived_at=null where id=$1",[original]);
    assert((await listWorkspaces(user)).some(row=>row.id===original));
    console.log("PASS: two databases, workspace routing, RLS, webhook isolation and replay, worker, placement, capacity guard and ambiguous ownership.");
  } finally {
    await closePools();
    for (const name of databases) await control.query("drop database " + name);
    for (const role of roles) await control.query("drop role " + role);
    await control.end();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
