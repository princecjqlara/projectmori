import { config } from "dotenv";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";

config({path:".env.local",quiet:true});

async function checkRelease(){
  const {shards,closePools,onShard,transaction}=await import("../src/server/db");
  const files=(await readdir("supabase/migrations")).filter(n=>n.endsWith(".sql")).sort();
  let issues=0;
  const fail=(id:string,message:string)=>{ issues++;console.error(id,message); };
  try {
    for(const shard of shards){
      const id=shard.id;
      try {
        await onShard(shard,()=>transaction(async db=>{
          await db.query("set local statement_timeout='8s'");
          await db.query("set local lock_timeout='1s'");
          const ledger=(await db.query("select name,checksum from public.mori_migrations")).rows;
          const pending=files.filter(n=>!ledger.some(r=>r.name===n));
          if(pending.length) fail(id,"Missing migrations "+pending.join(", "));
          for(const row of ledger){
            if(!files.includes(row.name)){
              fail(id,"Migration exists only in the database. Reconcile its history before releasing.");
              continue;
            }
            const sql=(await readFile("supabase/migrations/"+row.name,"utf8")).replace(/\r\n/g,"\n");
            if(![sql,sql.replace(/\n/g,"\r\n")].some(v=>createHash("sha256").update(v).digest("hex")===row.checksum))
              fail(id,"Checksum mismatch for "+row.name);
          }
          if(pending.length)return;
          const {rows:[status]}=await db.query(`select shard_id,
            pg_database_size(current_database())<stop_bytes writable,
            verified_backup_at is not null backup,
            (select count(*)::int from pg_inherits where inhparent in
              ('mori_contacts'::regclass,'mori_orders'::regclass,'mori_messages'::regclass,'mori_touchpoints'::regclass)) partitions,
            exists(select from pg_proc where proname='dispatch_due' and pronamespace='mori_private'::regnamespace
              and prosrc like '%reply_jobs%' and prosrc like '%worker_health%' and prosrc like '%ad_sync_state%') scheduler,
            exists(select from mori_private.worker_health where job='recover' and completed_at>now()-interval '30 minutes') recovery
            from mori_private.storage`);
          if(status?.shard_id!==id)fail(id,"Shard identity mismatch");
          if(!status?.writable)fail(id,"Write guard is active");
          if(!status?.backup)fail(id,"No verified backup recorded");
          if(status?.partitions!==32)fail(id,"Missing contact partitions");
          if(!status?.scheduler)fail(id,"Reinstall the scheduler");
          if(!status?.recovery)fail(id,"Recovery heartbeat missing or stale");
          if(id==="primary"){
            if(!(await db.query("select 1 from mori_private.employees where role='head' and suspended_at is null limit 1")).rowCount)
              fail(id,"No active organization Head");
            if((await db.query("select 1 from mori_private.tenant_routes where status<>'active' limit 1")).rowCount)
              fail(id,"Frozen tenant routes require review");
            if((await db.query("select 1 from mori_private.client_operations where completed_at is null limit 1")).rowCount)
              fail(id,"Unfinished client creations");
          }
        },undefined,true));
      }catch{fail(id,"Cannot verify database objects or reach server");}
    }
    try {
      const target=new URL("/auth/v1/settings",process.env.NEXT_PUBLIC_SUPABASE_URL);
      const res=await fetch(target,{headers:{apikey:process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!},
        signal:AbortSignal.timeout(8000),redirect:"error"});
      if(!res.ok) throw new Error();
      if((await res.json()).disable_signup!==true) fail("Auth","Public registration is enabled");
    }catch{fail("Auth","Cannot confirm hosted signup policy");}
    if(issues)process.exitCode=1;
    else console.log("Release checks passed. Verify the authenticated smoke tests before restoring traffic.");
  }finally{await closePools();}
}
checkRelease().catch(()=>{console.error("Release configuration unavailable.");process.exitCode=1;});
