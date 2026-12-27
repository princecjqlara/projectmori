import { config } from "dotenv";
config({ path: ".env.local", quiet: true });
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";

export function qaAuth() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
}
export function qaDatabase(): typeof import("../src/server/db") {
  // require also passes through Playwright's TypeScript loader in its worker.
  const db: typeof import("../src/server/db") = require("../src/server/db");
  if (db.shards.length!==1 || db.shards[0].id!=="primary")
    throw new Error("These QA fixtures require a single primary database.");
  return db;
}
const accounts = new Map<string,string>();
const organizations = new Set<string>();
export async function qaUser(name: string) {
  qaDatabase();
  const email = `mori-qa-${randomUUID()}@example.invalid`, password = `Mori!${randomUUID()}`;
  const admin = qaAuth();
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { full_name: name } });
  if (error) throw error;
  accounts.set(data.user.id,email);
  return { id: data.user.id, email, password };
}
// Only identities created in this process can receive a temporary Head grant.
export async function qaEmployee(user:{id:string;email:string}) {
  if (!accounts.has(user.id) || accounts.get(user.id)!==user.email)
    throw new Error("Expected a temporary QA login.");
  const {transaction} = qaDatabase();
  const org = randomUUID();
  await transaction(async db=>{
    const identity = await db.query("select 1 from auth.users where id=$1 and email=$2",[user.id,user.email]);
    if (!identity.rowCount) throw new Error("QA identity does not match the primary database.");
    await db.query("insert into mori_private.organizations(id,name) values($1,'Ephemeral QA team')",[org]);
    await db.query("insert into mori_private.employees(org_id,user_id,role,name,email) values($1,$2,'head','QA Head',$3)",
      [org,user.id,user.email]);
  });
  organizations.add(org);
  return org;
}
// Explicit IDs only; never delete by name, date, domain, or an unbounded query.
export async function cleanupQa(tenantIds: string[], userIds: string[], eventIds: string[] = []) {
  const { pool, transaction } = qaDatabase();
  if (userIds.some(id=>!accounts.has(id))) throw new Error("Refusing cleanup of a non-QA login.");
  await transaction(async db => {
    const orgs=[...organizations];
    const clients = await db.query("select tenant_id from mori_private.clients where org_id=any($1::uuid[]) and created_by=any($2::uuid[])",[orgs,userIds]);
    const owned = new Set<string>(clients.rows.map(row=>row.tenant_id));
    if (tenantIds.some(id=>!owned.has(id))) throw new Error("Refusing cleanup outside this QA organization.");
    if (eventIds.length) await db.query("delete from mori_webhook_events where id=any($1::text[])", [eventIds]);
    for (const id of owned) {
      await db.query("select set_config('mori.qa_tenant_id',$1,true)", [id]);
      const statements = ["mori_touchpoints", "mori_messages", "mori_orders", "mori_chunks", "mori_documents", "mori_faqs", "mori_audit", "mori_spend", "mori_ads", "mori_contacts", "mori_assignments", "mori_referrals", "mori_resources", "mori_memberships",
        "mori_private.onboarding","mori_private.subscription_payments","mori_private.subscriptions","mori_private.clients",
        "mori_private.page_routes","mori_private.webhook_backlog","mori_private.membership_routes","mori_private.tenant_routes"]
        .map(table => `delete from ${table} where tenant_id=current_setting('mori.qa_tenant_id')::uuid;`).join("\n");
      await db.query(`do $$ begin ${statements} delete from mori_tenants where id=current_setting('mori.qa_tenant_id')::uuid; end $$;`);
    }
    await db.query("delete from mori_private.agency_activity where org_id=any($1::uuid[])",[orgs]);
    await db.query("delete from mori_private.facebook_candidates where org_id=any($1::uuid[])",[orgs]);
    await db.query("delete from mori_private.employees where org_id=any($1::uuid[]) and user_id=any($2::uuid[])",[orgs,userIds]);
    await db.query("delete from mori_private.organizations where id=any($1::uuid[])",[orgs]);
  });
  for (const id of userIds) {
    const { error } = await qaAuth().auth.admin.deleteUser(id);
    if (error) throw error;
    accounts.delete(id);
  }
  organizations.clear();
  await pool.end();
}
