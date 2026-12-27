import { config } from "dotenv";
import { z } from "zod";
config({ path: ".env.local", quiet: true });

// This script is intentionally not exposed by an HTTP endpoint. The operator
// chooses one trusted identity and explicitly enumerates legacy businesses.
async function bootstrap() {
  const [, , userId, organization, ...tenantIds] = process.argv;
  z.uuid().parse(userId);
  const name = z.string().trim().min(2).max(100).parse(organization);
  z.array(z.uuid()).parse(tenantIds);
  const { closePools, pool, transaction } = await import("../src/server/db");
  const { workspaceShard } = await import("../src/server/workspace-shards");
  try {
    const {rows:[person]} = await pool.query(
      "select email,coalesce(nullif(raw_user_meta_data->>'full_name',''),email) as name from auth.users where id=$1 and email_confirmed_at is not null",
      [userId],
    );
    if (!person) throw new Error("unconfirmed");
    const workspaces: {id:string;name:string}[] = [];
    for (const id of tenantIds) {
      const shard = await workspaceShard(id);
      const {rows:[row]} = await shard.pool.query(`select t.id,t.name from mori_tenants t
        join mori_memberships m on t.id=m.tenant_id where t.id=$1 and m.user_id=$2 and m.role='head'
        and t.archived_at is null`,[id,userId]);
      if (!row) throw new Error("membership");
      workspaces.push(row);
    }
    await transaction(async db=>{
      await db.query("select pg_advisory_xact_lock(hashtext('agency-bootstrap'))");
      const {rows:[existing]}=await db.query(`select e.org_id,e.role,o.name from mori_private.employees e
        join mori_private.organizations o on o.id=e.org_id where e.user_id=$1`,[userId]);
      if (existing && (existing.role!=="head" || existing.name!==name)) throw new Error("conflict");
      const org=existing?.org_id ?? (await db.query("insert into mori_private.organizations(name) values($1) returning id",[name])).rows[0].id;
      if (!existing) await db.query("insert into mori_private.employees(user_id,org_id,role,name,email) values($1,$2,'head',$3,$4)",
        [userId,org,person.name,person.email]);
      for (const tenant of workspaces) {
        const result = await db.query(`insert into mori_private.clients as c(tenant_id,org_id,name,created_by)
          values ($1,$2,$3,$4) on conflict (tenant_id) do update set name=excluded.name
          where c.org_id=excluded.org_id`,[tenant.id,org,tenant.name,userId]);
        if (!result.rowCount) throw new Error("conflict");
      }
    });
    console.log("Organization ready. Verified client accounts:",workspaces.length);
  } finally {await closePools();}
}
bootstrap().catch(()=>{
  console.error("Enrollment failed. Verify migrations, confirmed user UUID, organization name, routes and existing Head memberships.");
  process.exitCode = 1;
});
