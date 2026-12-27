import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";

// Opt in only against a disposable local cluster. Each run uses a new database
// and a fake Auth identity. No invitation is sent and no service key is read.
vi.mock("@/server/auth",async original=>({
  ...await original<typeof import("@/server/auth")>(),
  getUser: async(request:Request)=>({id:request.headers.get("x-test-user")}),
  adminSupabase:()=>{throw new Error("External Auth calls disabled in this test.");},
}));
const port=Number(process.env.MORI_TEST_PG_PORT);
it.skipIf(!port)("isolates invited clients and gates automated replies by subscription", async()=>{
  expect(Number.isInteger(port) && port>1024 && port<=65535).toBe(true);
  const options={host:"127.0.0.1",user:"postgres",port,ssl:false};
  const control=new Pool({...options,database:"postgres"});
  const database="mori_agency_"+randomUUID().replaceAll("-","");
  const pool=new Pool({...options,database});
  const old=Reflect.get(globalThis,"moriRegistry");
  await control.query("create database "+database);
  try {
    Reflect.set(globalThis,"moriRegistry",{scope:new AsyncLocalStorage(),shards:[{id:"primary",pool}]});
    const {agencyAction,agencyOverview}=await import("@/server/agency");
    const {botSubscriptionActive}=await import("@/server/subscriptions");
    await pool.query(`create schema extensions; create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$select null::uuid$$;`);
    for(const file of (await readdir("supabase/migrations")).filter(f=>f.endsWith(".sql")).sort()){
      const sql=await readFile("supabase/migrations/"+file,"utf8");
      // Avoid cluster-wide role changes. This suite exercises the server-only
      // agency handlers, not authenticated SQL (covered by verify-shards).
      await pool.query(sql.replace("create extension if not exists vector with schema extensions;","")
        .replace("extensions.vector(1536)","real[]").replace(/\bauthenticated\b/g,"pg_monitor").replace(/\banon\b/g,"pg_read_all_settings"));
    }
    const [head,staff,client,other]=[randomUUID(),randomUUID(),randomUUID(),randomUUID()];
    const org=randomUUID();
    await pool.query("insert into auth.users select unnest($1::uuid[])",[[head,staff,client,other]]);
    await pool.query("insert into mori_private.organizations(id,name) values($1,'Demo')",[org]);
    await pool.query(`insert into mori_private.employees(org_id,user_id,name,email,role)
      values ($1,$2,'Head','head@example.invalid','head'),($1,$3,'Staff','staff@example.invalid','member')`,[org,head,staff]);
    let id="";
    const req=(user:string,body?:object)=>new Request("http://localhost/api/agency",{method:body?"POST":"GET",
      headers:{"x-test-user":user,"x-tenant-id":id},body:JSON.stringify(body)});
    const post=(user:string,body:object)=>agencyAction(req(user,body));
    const create={action:"create",name:"Cafe"};
    await expect(post(client,create)).rejects.toMatchObject({status:403});
    id=(await post(staff,create) as {id:string}).id;
    expect(await botSubscriptionActive(id)).toBe(false);
    await expect(post(staff,{action:"archive",id,archived:true})).rejects.toMatchObject({status:403});
    await pool.query(`insert into mori_memberships(tenant_id,user_id,role,name,email)
      values ($1,$2,'client','Client','client@example.invalid')`,[id,client]);
    await pool.query(`insert into mori_resources(tenant_id,id,name,type,token_encrypted,connected_by)
      values ($1,'a','Ads','ad_account','fake',$2), ($1,'p','Page','page','fake',$2)`,[id,head]);
    const assigned={action:"assign",userId:staff,resources:["p"],revoke:false};
    await expect(post(client,assigned)).rejects.toMatchObject({status:403});
    await post(head,assigned);
    await expect(agencyOverview(req(other))).rejects.toMatchObject({status:403});
    const lead={action:"onboard",revision:0,submit:true,
      details:{email:"client@example.invalid",representative:"Test",profile:{description:"Coffee"}}};
    await post(client,lead);
    await expect(post(client,lead)).rejects.toMatchObject({status:409});
    const plan={action:"plan",plan:"Trial",date:new Date().toISOString().slice(0,10),state:"active",
      allowance:500,amount_minor:2500,grace_days:0};
    await expect(post(staff,plan)).rejects.toMatchObject({status:403});
    await post(head,plan);
    expect(await botSubscriptionActive(id)).toBe(true);
    await pool.query("insert into mori_private.ai_usage_events(tenant_id,page_id,provider,model,purpose,cost_usd) values($1,'p','fake','model','test',1.25)",[id]);
    const payment={action:"payment",amount_minor:2500,reference:"receipt"};
    await post(head,payment);
    await expect(post(head,payment)).rejects.toMatchObject({status:409});
    const view=await agencyOverview(req(client));
    expect(view.current?.resources.map(r=>r.id)).toEqual(["p"]);
    expect(view.current?.usage[0].cost).toBeNull();
    expect(view.employees).toEqual([]);
    expect(view.leads).toEqual([]);
    const owner=await agencyOverview(req(head));
    expect(owner.leads[0].phase).toBe("For review");
    expect(owner.current?.usage[0].cost).toBe(1.25);
    await post(head,{...assigned,revoke:true});
    await expect(post(staff,lead)).rejects.toMatchObject({status:403});
    await post(head,{action:"archive",id,archived:true});
    expect(await botSubscriptionActive(id)).toBe(false);
    await expect(agencyOverview(req(client))).rejects.toMatchObject({status:403});
    await post(head,{action:"archive",id,archived:false});
    expect(await botSubscriptionActive(id)).toBe(true);
  }finally{
    Reflect.set(globalThis,"moriRegistry",old);
    await pool.end();
    await control.query("drop database "+database);
    await control.end();
  }
},180000);
