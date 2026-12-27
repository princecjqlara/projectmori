// Disposable local integration test. No hosted Supabase, Graph or AI traffic.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { readdir,readFile } from "node:fs/promises";
import { Pool } from "pg";

async function main() {
  const port=Number(process.env.MORI_TEST_PG_PORT);
  assert(Number.isInteger(port) && port>1024 && port<=65535, "Use a disposable local PostgreSQL cluster.");
  const database="access_"+randomUUID().replaceAll("-","");
  const options={host:"127.0.0.1",port,user:"postgres",ssl:false};
  const ctl=new Pool({...options,database:"postgres"});
  const created:string[]=[];
  const role="mori_"+randomUUID().replaceAll("-","");
  const head=randomUUID(),leader=randomUUID(),staff=randomUUID(),client=randomUUID(),outsider=randomUUID();
  const tenant=randomUUID(), other=randomUUID();
  const contact=randomUUID();
  const original=global.fetch;
  delete process.env.MORI_SHARD_URLS;
  process.env.DATABASE_URL="postgresql://postgres@127.0.0.1:"+port+"/"+database;
  process.env.NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:1";
  process.env.SUPABASE_SECRET_KEY="test";
  global.fetch=async (url,init)=>{
    assert.equal(String(url),"http://127.0.0.1:1/auth/v1/user");
    const id=new Headers(init?.headers).get("authorization")?.split(" ")[1];
    assert(id && new Set<string>([head,leader,staff,client,outsider]).has(id));
    return Response.json({id});
  };
  const { pool,closePools }=await import("../src/server/db");
  Object.assign(pool.options,{ssl:false});
  try {
    await ctl.query("create database "+database);
    created.push(database);
    await ctl.query("create role "+role+" nologin");
    // Use per-test roles so multiple disposable tests may run concurrently.
    const originalConnect = pool.connect.bind(pool);
    const db=await originalConnect();
    try {
      await db.query(`create schema auth; create schema extensions;
        create table auth.users(id uuid primary key);
        create function auth.uid() returns uuid language sql stable as $$
          select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid
        $$;`);
      for(const name of (await readdir("supabase/migrations")).sort()) {
        if (!name.endsWith(".sql")) continue;
        const sql=(await readFile("supabase/migrations/"+name,"utf8"))
          .replace("create extension if not exists vector with schema extensions;","")
          .replaceAll("extensions.vector(1536)","real[]")
          .replace(/\banon\b/g,role).replace(/\bauthenticated\b/g,role);
        await db.query(sql);
      }
      await db.query("insert into mori_tenants(id,name) values($1,'One'),($2,'Two')",[tenant,other]);
      for(const [id,label] of [[head,"head"],[leader,"admin"],[staff,"member"],[client,"client"]]) {
        await db.query("insert into auth.users values($1)",[id]);
        await db.query("insert into mori_memberships(tenant_id,user_id,role,name,email) values($1,$2,$3,$3,'qa@example.invalid')",[tenant,id,label]);
      }
      await db.query(`insert into mori_resources(tenant_id,id,name,type,token_encrypted,connected_by)
        values($1,'101','One','page','secret',$2),($1,'102','Two','page','secret',$2)`,[tenant,head]);
      await db.query("insert into mori_assignments values($1,$2,'101'),($1,$3,'101')",[tenant,leader,staff]);
      await db.query(`insert into mori_contacts(tenant_id,id,name,page_id)
        values($1,$2,'Jane','101'),($1,gen_random_uuid(),'Hidden','102')`,[tenant,contact]);
    } finally { db.release(); }
    // Substitute only the database role name, keeping the actual request/transaction path.
    pool.on("acquire",connection=>{
      if (Object.hasOwn(connection,"query")) return;
      const raw=connection.query.bind(connection);
      connection.query=((sql:string, ...args:unknown[])=>Reflect.apply(raw,connection,[
        sql==="set local role authenticated"?"set local role "+role:sql,...args])) as typeof connection.query;
    });
    const api=await import("../src/app/api/[...path]/route");
    const tools=await import("../src/app/api/contact-tools/route");
    const studio=await import("../src/app/api/studio/route");
    const request=(actor:string,method="GET",body?:unknown,t=tenant)=>new Request("http://localhost/api/test",{
      method,headers:{"x-tenant-id":t,Authorization:"Bearer "+actor},body:JSON.stringify(body),
    });
    const path=(...path:string[])=>({params:Promise.resolve({path})});
    const snapshot=async(id:string)=>{
      const res=await api.GET(request(id),path("snapshot"));
      assert.equal(res.status,200);
      return res.json();
    };
    assert.equal((await api.POST(request(client,"POST",{}),path("workspaces"))).status,403);
    assert.equal((await api.POST(request(leader,"POST",{}),path("members"))).status,403);
    assert.equal((await api.GET(request(outsider),path("snapshot"))).status,403);
    assert.equal((await api.GET(request(head,"GET",undefined,other),path("snapshot"))).status,403);
    assert.equal((await snapshot(head)).contacts.length,2);
    const restricted=await snapshot(leader);
    assert.deepEqual(restricted.resources.map((r:{id:string})=>r.id),["101"]);
    assert.equal(restricted.contacts.length,1);
    const portal=await snapshot(client);
    assert.equal(portal.resources.length,2);
    assert.deepEqual(portal.contacts,[]);
    assert.deepEqual(portal.members,[]);
    assert(!JSON.stringify(portal).includes("secret"));
    const edit={email:"jane@example.invalid",phone:"001",tags:["VIP"],custom_fields:{Color:"Green"}};
    assert.equal((await api.PATCH(request(client,"PATCH",edit),path("contacts",contact))).status,403);
    assert.equal((await api.PATCH(request(staff,"PATCH",edit),path("contacts",contact))).status,200);
    const share={action:"share",id:contact,userId:staff,remove:false};
    assert.equal((await tools.POST(request(leader,"POST",{...share,userId:client}))).status,403);
    assert.equal((await tools.POST(request(leader,"POST",share))).status,200);
    const shared=(await snapshot(staff)).contacts[0];
    assert.deepEqual(shared.shared_with,[staff]);
    const history=await tools.GET(new Request("http://localhost/api/contact-tools?id="+contact,{headers:request(staff).headers}));
    assert.equal(history.status,200);
    assert.equal((await history.json()).changes.length,2);
    assert.deepEqual(shared.custom_fields,edit.custom_fields);
    assert.equal((await studio.POST(request(staff,"POST",{action:"toggle",page:"102",revision:0,enabled:true}))).status,403);
    const launch={action:"publish",page:"101",revision:0,config:{name:"Test",answers:[],documents:[],autofill:false,fields:[{key:"plan",label:"Preferred plan",type:"text",required:true}],followups:[]}};
    assert.equal((await studio.POST(request(client,"POST",launch))).status,403);
    assert.equal((await studio.POST(request(staff,"POST",launch))).status,200);
    assert.deepEqual((await snapshot(staff)).page_fields,{"101":launch.config.fields});
    assert.equal((await studio.POST(request(client,"POST",{action:"toggle",page:"101",revision:1,enabled:true}))).status,200);
    assert.deepEqual((await pool.query("select enabled from mori_private.page_bots order by page_id")).rows,[{enabled:true},{enabled:false}]);
    await pool.query("delete from mori_assignments where tenant_id=$1 and user_id=$2",[tenant,staff]);
    assert.deepEqual((await snapshot(staff)).contacts,[]);
    assert.equal((await pool.query("select 1 from mori_contact_shares")).rowCount,0);
    await pool.query("update mori_tenants set archived_at=now() where id=$1",[tenant]);
    assert.equal((await api.GET(request(head),path("snapshot"))).status,403);
    console.log("PASS: invitation boundary, client portal, tenant and Page isolation, contact editing and sharing, revocation, bot controls, archive.");
  } finally {
    global.fetch=original;
    await closePools();
    if(created.length) await ctl.query("drop database "+database);
    await ctl.query("drop role if exists "+role);
    await ctl.end();
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
