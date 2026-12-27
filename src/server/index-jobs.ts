import {currentPool,transaction} from "./db";
import {embed} from "./knowledge";

export async function processIndexJobs(deadline:number) {
  const pool=currentPool();
  let indexed=0;
  for(let i=0;i<16 && Date.now()<deadline;i++){
    const {rows:[job]}=await pool.query(`update mori_private.index_jobs j
      set available_at=now()+interval '2 minutes',attempts=attempts+1
      where document_id=(select q.document_id from mori_private.index_jobs q
        join mori_tenants t on t.id=q.tenant_id
        where q.available_at<=now() and t.archived_at is null order by q.available_at
        for update of q skip locked limit 1)
      returning tenant_id,document_id,next_chunk,attempts,chunks->>next_chunk as content,jsonb_array_length(chunks) as total`);
    if(!job) break;
    const args=[job.tenant_id,job.document_id,job.next_chunk,job.attempts];
    try {
      const vector=await embed(job.content,job.tenant_id);
      if(!vector) throw new Error("Embeddings unavailable");
      await transaction(async db=>{
        const done=job.next_chunk+1>=job.total;
        const claim=await db.query((done?"delete from mori_private.index_jobs":"update mori_private.index_jobs set next_chunk=next_chunk+1,attempts=0,available_at=now()")+
          " where tenant_id=$1 and document_id=$2 and next_chunk=$3 and attempts=$4",args);
        if(!claim.rowCount)return;
        await db.query("insert into mori_chunks(tenant_id,document_id,chunk_index,content,embedding) values ($1,$2,$3,$4,$5::extensions.vector)",
          [...args.slice(0,3),job.content,JSON.stringify(vector)]);
        await db.query("update mori_documents set chunk_count=$3,status=$4 where tenant_id=$1 and id=$2",
          [job.tenant_id,job.document_id,job.next_chunk+1,done?"ready":"processing"]);
        indexed++;
      });
    }catch{
      if(job.attempts>=3) await transaction(async db=>{
        const removed=await db.query("delete from mori_private.index_jobs where tenant_id=$1 and document_id=$2 and next_chunk=$3 and attempts=$4",args);
        if(removed.rowCount) await db.query("update mori_documents set status='failed',error='Indexing paused after three attempts. Check AI budget and provider before reuploading.' where tenant_id=$1 and id=$2",args.slice(0,2));
      });
    }
  }
  return {indexed};
}
