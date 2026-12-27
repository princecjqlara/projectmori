// Only invoked by verify-access in its isolated, disposable PostgreSQL database.
import { strict as assert } from "node:assert";
import type { Pool } from "pg";
import { gzipSync } from "node:zlib";

export async function auditCapacity(
  pool: Pool, tenant: string, snapshot: (tag?: string,mode?:string) => Promise<Response>, studio: () => Promise<Response>,
  directory:()=>Promise<Response>,
) {
  const match = /^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/(access_[a-f0-9]{32})$/.exec(
    process.env.DATABASE_URL ?? "",
  );
  assert(match && match[1] === (await pool.query("select current_database() db")).rows[0].db);
  if (process.argv.includes("--operations")) {
    const { ingestFacebookEvent,processWebhookBatch,processReplies } = await import("../src/server/worker");
    for (const [sender,offset] of [["late", -5_000], ["fresh", 0]] as const) {
      await pool.query(`insert into mori_contacts(tenant_id,page_id,external_id,last_inbound_at)
        values($1,'101',$2,now()-interval '1 second')`,[tenant,sender]);
      await ingestFacebookEvent("101",{sender:{id:sender}, timestamp:Date.now()+offset,
        message:{text:"STOP",mid:"stop-"+sender}});
      const state = await pool.query(`select c.opted_out,c.bot_state,count(m.id) messages
        from mori_contacts c left join mori_messages m on m.contact_id=c.id and m.tenant_id=c.tenant_id
        where c.tenant_id=$1 and c.external_id=$2 group by c.id`,[tenant,sender]);
      console.log(sender,state.rows);
      assert.deepEqual(state.rows,[{opted_out:true,bot_state:"stopped",messages:1}]);
    }
    const queued={sender:{id:"queued"},timestamp:Date.now(),message:{mid:"first",text:"hello"}};
    const stop={...queued,message:{mid:"last",text:"STOP"}};
    const payload={entry:[{id:"101",messaging:[queued,queued,{...queued,timestamp:1e20},stop]}]};
    await pool.query("insert into mori_webhook_events(id,payload) values('batch',$1)",[payload]);
    await processWebhookBatch(1);
    assert.deepEqual((await pool.query("select status,next_event from mori_webhook_events where id='batch'")).rows,
      [{status:"failed",next_event:0}]);
    assert.equal((await pool.query("select 1 from mori_private.reply_jobs")).rowCount,1);
    assert.equal(await processReplies(10,Infinity),1);
    assert.equal((await pool.query("select 1 from mori_private.reply_jobs")).rowCount,0);
    assert.equal((await pool.query("select 1 from mori_contacts where external_id='queued' and opted_out")).rowCount,1);
    assert.equal((await pool.query("select 1 from mori_messages where external_id in ('first','last')")).rowCount,2);
    console.log("PASS: duplicate delivery, malformed event, later STOP and queued reply cancellation");
    // Warm every pool connection before testing a simultaneous Studio refresh.
    const connections = await Promise.all(Array.from({length:8},()=>pool.connect()));
    for (const db of connections) db.release();
    for (const count of [1,4,8]) {
      const started=performance.now();
      const result=await Promise.all(Array.from({length:count},async()=>{
        const res=await studio();
        await res.arrayBuffer();
        return res.status;
      }));
      console.log("studio",JSON.stringify({count,status:result,wallMs:Math.round(performance.now()-started)}));
      assert(result.every(code => code === 200));
    }
    return;
  }
  const sizes = async () => (await pool.query(`select
    (select sum(pg_total_relation_size(relid))::bigint from pg_partition_tree('mori_contacts') where isleaf) contacts_bytes,
    (select sum(pg_total_relation_size(relid))::bigint from pg_partition_tree('mori_messages') where isleaf) messages_bytes,
    pg_total_relation_size('mori_private.contact_identities')+pg_total_relation_size('mori_private.contact_children') registry_bytes`)).rows[0];
  console.log("empty fixture",await sizes());
  const burst = process.argv.includes("--burst");
  console.log(burst ? "Same timestamp per batch" : "One second between messages");
  let previous=0;
  for (const total of [1000,5000,10000]) {
    await pool.query(`with rows as (
      insert into mori_contacts(tenant_id,page_id,name,external_id,form_answers,notes)
      select $1,'101','Example customer '||i,i::text,'{"city":"Manila","item":"Sample product"}',repeat('x',80)
      from generate_series($2::int,$3::int) i returning tenant_id,id)
      insert into mori_messages(tenant_id,contact_id,direction,sender,text,sent_at)
      select tenant_id,id,'inbound','contact',repeat('y',120),
        case when $4::boolean then now() else
          '2026-01-01'::timestamptz + (3*$2::int+row_number() over()) * interval '1 second' end
      from rows cross join generate_series(1,3)`,
    [tenant,previous+1,total,burst]);
    previous=total;
    await pool.query("analyze mori_contacts; analyze mori_messages");
    const startPage=performance.now();
    const page=await directory();
    const bytes=Buffer.from(await page.arrayBuffer());
    assert.equal(JSON.parse(bytes.toString()).contacts.length,50);
    console.log("directory",total,bytes.length,Math.round(performance.now()-startPage),"ms");
    const warm=await snapshot(undefined,"overview");
    assert.equal(warm.status,200);
    const tag=warm.headers.get("etag");
    assert(tag);
    const body=Buffer.from(await warm.arrayBuffer());
    const data=JSON.parse(body.toString());
    assert.equal(data.contacts.length,total+1);
    console.log({generated:total,visible:data.contacts.length,messages:data.messages.length,
      bytes:body.length,syntheticGzip:gzipSync(body).length,...await sizes()});
    for (const conditional of [false,true]) {
      const times:number[]=[];
      const codes:number[]=[];
      for (let i=0;i<3;i++) {
        const start=performance.now();
        const result=await snapshot(conditional?tag:undefined,"overview");
        assert.equal(result.status,conditional?304:200);
        await result.arrayBuffer();
        times.push(Math.round(performance.now()-start));
        codes.push(result.status);
      }
      console.log({conditional,timesMs:times,status:codes});
    }
  }
}
