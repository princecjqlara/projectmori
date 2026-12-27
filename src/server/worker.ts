import { withinDeadline } from "./deadline";
import { processIndexJobs } from "./index-jobs";
import { contactFirstName } from "@/lib/contact-details";
import { checkedShards, checkWritable, observeStorage, shardById, flushWebhookBacklog } from "./workspace-shards";
import { currentPool, onShard, transaction, audit } from "./db";
import { contactStore } from "./contact-store";
import { botReply } from "./bot";
import { pageBot } from "./page-bot";
import { withUsage } from "./ai-usage";
import { syncContactProfile } from "./contact-profile";
import { autofillContact } from "./autofill";
import { isOptOutMessage } from "@/lib/intake";
import { sendMessage } from "./facebook";
import { messagePermission } from "@/lib/domain";
import { syncAds, optimizeAds } from "./sync";
import type { Contact, Tenant, Touchpoint } from "@/lib/types";
type Referral = { ad_id?: string; source?: string };
type RemoteEvent = {
  sender?: { id: string };
  recipient?: { id: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    referral?: Referral;
    attachments?: { type: string; payload?: { url?: string } }[];
  };
  referral?: Referral;
  postback?: { mid?: string; title?: string; referral?: Referral };
};
type Payload = { entry: { id: string; messaging?: RemoteEvent[] }[] };
export async function ingestFacebookEvent(pageId: string, event: RemoteEvent) {
  const pool = currentPool();
  if (
    event.message?.is_echo ||
    !event.sender?.id ||
    (!event.message && !event.postback && !event.referral)
  )
    return;
  const externalId = event.message?.mid || event.postback?.mid;
  const { rows: resources } = await pool.query(
    "select tenant_id from mori_resources where id=$1 and type='page' and status='connected' and (connected_since is null or connected_since <= $2::timestamptz)",
    [pageId, event.timestamp ? new Date(event.timestamp).toISOString() : null],
  );
  for (const resource of resources) {
    const tenantId = resource.tenant_id;
    const tenant = (
      await pool.query<{archived_at:Date|null}>("select archived_at from mori_tenants where id=$1", [
        tenantId,
      ])
    ).rows[0];
    if (!tenant) continue;
    const stop=isOptOutMessage(event.message?.text || event.postback?.title || "");
    if (tenant.archived_at && !stop) {
      await audit(pool,tenantId,null,"webhook.archived_skipped");
      continue;
    }
    let referral =
      event.referral || event.message?.referral || event.postback?.referral;
    const instant = new Date(
      Math.min(event.timestamp || Date.now(), Date.now()),
    ).toISOString();
    if (referral) {
      await pool.query(
        "insert into mori_referrals (tenant_id,page_id,external_id,occurred_at,source_ad_id,source) values ($1,$2,$3,$4,$5,$6) on conflict do nothing",
        [
          tenantId,
          pageId,
          event.sender.id,
          instant,
          referral.ad_id || null,
          referral.source || "UNKNOWN",
        ],
      );
      // Late referral metadata can repair a missing first-inquiry attribution only when
      // timestamps agree closely. Returning customers retain their original acquisition ad.
      if (referral.source === "ADS" && referral.ad_id)
        await pool.query(
          "update mori_contacts set source_ad_id=$4 where tenant_id=$1 and page_id=$2 and external_id=$3 and source_ad_id is null and abs(extract(epoch from (first_inquiry_at-$5::timestamptz)))<=300",
          [tenantId, pageId, event.sender.id, referral.ad_id, instant],
        );
    }
    if (!externalId) continue;
    if (!referral) {
      const cached = (
        await pool.query(
          "select source_ad_id,source from mori_referrals where tenant_id=$1 and page_id=$2 and external_id=$3 and occurred_at between $4::timestamptz-interval '24 hours' and $4::timestamptz order by occurred_at desc limit 1",
          [tenantId, pageId, event.sender.id, instant],
        )
      ).rows[0];
      if (cached)
        referral = { ad_id: cached.source_ad_id, source: cached.source };
    }
    const attachment = event.message?.attachments?.[0];
    await transaction(async (db) => {
      // Serialize incoming messages for this Page-scoped identity.
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [
        `${tenantId}:${pageId}:${event.sender!.id}`,
      ]);
      const prior = (
        await db.query<Contact>(
          "select * from mori_contacts where tenant_id=$1 and id=(select id from mori_private.contact_identities where tenant_id=$1 and page_id=$2 and external_id=$3)",
          [tenantId, pageId, event.sender!.id],
        )
      ).rows[0];
      const adOpened =
        (!prior || Date.parse(instant) < Date.parse(prior.first_inquiry_at)) &&
        !!event.message &&
        !!referral?.ad_id &&
        referral.source === "ADS";
      const { rows } = await db.query<Contact>(
        "insert into mori_contacts (tenant_id,page_id,external_id,source,source_ad_id,first_inquiry_at,last_inbound_at,ad_window_opened_at,id) values ($1,$2,$3,'messenger',$4,$5,$5,$6,coalesce($7,gen_random_uuid())) on conflict (id) do update set last_inbound_at=greatest(mori_contacts.last_inbound_at,excluded.last_inbound_at),source_ad_id=case when excluded.first_inquiry_at<mori_contacts.first_inquiry_at then excluded.source_ad_id else mori_contacts.source_ad_id end,ad_window_opened_at=case when excluded.first_inquiry_at<mori_contacts.first_inquiry_at then excluded.ad_window_opened_at else mori_contacts.ad_window_opened_at end,first_inquiry_at=least(mori_contacts.first_inquiry_at,excluded.first_inquiry_at) returning *",
        [
          tenantId,
          pageId,
          event.sender!.id,
          referral?.source === "ADS" ? referral.ad_id || null : null,
          instant,
          adOpened ? instant : null,
          prior?.id ?? null,
        ],
      );
      const contact = rows[0];
      const stored = await db.query(
        "insert into mori_messages (tenant_id,contact_id,direction,sender,text,sent_at,external_id,media_url,media_type) values ($1,$2,'inbound','contact',$3,$4,$5,$6,$7) on conflict (tenant_id,contact_id,external_id) do nothing returning id",
        [
          tenantId,
          contact.id,
          event.message?.text || event.postback?.title || "",
          instant,
          externalId,
          attachment?.payload?.url || null,
          attachment?.type || null,
        ],
      );
      // A delayed STOP still withdraws consent. Persist it with the message,
      // before reply freshness, profile enrichment, or any model call.
      if (stored.rowCount && stop) {
        await db.query("update mori_contacts set opted_out=true,bot_state='stopped' where tenant_id=$1 and id=$2", [tenantId,contact.id]);
        await db.query("update mori_touchpoints set status='cancelled',reason='Opted out' where tenant_id=$1 and contact_id=$2 and status in ('scheduled','blocked','needs_human')",[tenantId,contact.id]);
        return;
      }
      if (stored.rowCount && !contact.opted_out && (!prior?.last_inbound_at || Date.parse(instant)>=Date.parse(prior.last_inbound_at))) {
        await db.query(`insert into mori_private.reply_jobs(tenant_id,contact_id,page_id,message_id,first_message)
          values ($1,$2,$3,$4,$5) on conflict do nothing`,[tenantId,contact.id,pageId,stored.rows[0].id,!prior]);
      }
    });
  }
}

// Claim in one statement, then release the connection before external calls.
// A failed or uncertain send is never replayed automatically.
export async function processReplies(limit:number,deadline:number) {
  const pool=currentPool();
  let completed=0;
  for(let i=0;i<limit && Date.now()<deadline;i++){
    const {rows:[job]}=await pool.query(`update mori_private.reply_jobs j set status='processing',claimed_at=now()
      where j.id=(select q.id from mori_private.reply_jobs q
        where q.status='pending' and not exists (
          select from mori_private.reply_jobs prev where prev.tenant_id=q.tenant_id and prev.contact_id=q.contact_id
          and prev.id<q.id and prev.status<>'failed')
        order by q.id for update skip locked limit 1) returning *`);
    if(!job) break;
    const {tenant_id:tenantId,contact_id:contactId,page_id:pageId}=job;
    try{
      const {rows:[row]}=await pool.query(`select t.*,m.text inbound from mori_tenants t
        join mori_messages m on m.tenant_id=t.id and m.contact_id=$2 and m.id=$3
        join mori_resources r on r.tenant_id=t.id and r.id=$4 and r.status='connected'
        where t.id=$1 and t.archived_at is null`,[tenantId,contactId,job.message_id,pageId]);
      let current=await contactStore(pool,tenantId,contactId).read();
      if(row && current && current.page_id===pageId && !current.opted_out){
        const active=await pageBot(row,pageId);
        if(active.autofill_enabled){
          try {current=(await autofillContact(active,current)).contact;}
          catch {await audit(pool,tenantId,null,"contact.autofill_failed",{contact_id:contactId});}
        }
        const contact=current;
        await withUsage({tenant:tenantId,page:pageId,contact:contactId,purpose:"bot"},()=>
          botReply(active,contact,row.inbound,job.first_message));
        if(Date.now()<deadline) await syncContactProfile(tenantId,contactId).catch(()=>{});
      }
      await pool.query("delete from mori_private.reply_jobs where id=$1",[job.id]);
      completed++;
    }catch{
      await transaction(async db=>{
        await db.query("update mori_private.reply_jobs set status='failed' where id=$1",[job.id]);
        await db.query("update mori_contacts set bot_state='human' where tenant_id=$1 and id=$2 and not opted_out",[tenantId,contactId]);
        await audit(db,tenantId,null,"bot.error_handoff",{contact_id:contactId});
      });
    }
  }
  return completed;
}
type WorkerJob = "recover" | "webhooks" | "touchpoints" | "sync" | "due";

async function withWorkerLock<T>(name:string, job: () => Promise<T>): Promise<T | { busy: true }> {
  const pool = currentPool();
  const lock = await pool.connect();
  let discard = true;
  try {
    const acquired = (await lock.query("select pg_try_advisory_lock(hashtext($1)) as ok",["mori_worker:"+name])).rows[0].ok;
    if (!acquired) {
      discard = false;
      return { busy: true };
    }
    try { return await job(); }
    finally {
      await lock.query("select pg_advisory_unlock(hashtext($1))",["mori_worker:"+name]);
      discard = false;
    }
  } finally {
    lock.release(discard);
  }
}

export async function recoverInterruptedWork() {
  const pool = currentPool();
  // Bound maintenance to keep lock and connection time predictable.
  await pool.query("delete from mori_sync_changes where ctid in (select ctid from mori_sync_changes where occurred_at<now()-interval '7 days' limit 2000)");
  await pool.query("delete from mori_sync_idempotency where expires_at is not null and expires_at<now()");
  await pool.query("delete from mori_webhook_events where ctid in (select ctid from mori_webhook_events where status='done' and updated_at<now()-interval '7 days' limit 2000)");
  await pool.query("delete from mori_audit where ctid in (select ctid from mori_audit where created_at<now()-interval '90 days' limit 2000)");
  await pool.query("delete from mori_referrals where ctid in (select ctid from mori_referrals where occurred_at<now()-interval '30 days' limit 2000)");
  await checkWritable(pool);
  await pool.query("update mori_touchpoints set status='needs_human',reason='Worker interrupted; check delivery before retrying' where status='sending' and scheduled_at<now()-interval '15 minutes'");
  await pool.query("update mori_webhook_events set status='pending',error=null where status='processing' and updated_at<now()-interval '15 minutes'");
  await pool.query("update mori_messages set status='needs_review' where direction='outbound' and status='sending' and sent_at<now()-interval '15 minutes'");
  await pool.query("update mori_private.reply_jobs set status='failed' where status='processing' and claimed_at<now()-interval '15 minutes'");
  await pool.query("delete from mori_private.ai_reservations where expires_at<now()-interval '1 day'");
  await pool.query("delete from mori_private.ad_observations where day<current_date-10");
  await pool.query("insert into mori_private.worker_health(job) values('recover') on conflict(job) do update set completed_at=now()");
  return { recovered: true };
}

export async function processWebhookBatch(limit = 50, eventId?: string, deadline = Infinity) {
  const pool = currentPool();
  let events = 0;
  // Hold only one claimed payload at a time, even for large batches.
  const pending = await pool.query<{id:string}>(
    "select id from mori_webhook_events where status='pending' and ($2::text is null or id=$2) order by created_at limit $1",
    [limit, eventId ?? null],
  );
  for (const {id} of pending.rows) {
    if (Date.now() >= deadline) break;
    const { rows:[row] } = await pool.query<{next_event:number; failed_events:number; payload:Payload}>(
      "update mori_webhook_events set status='processing',attempts=attempts+1,updated_at=now() where id=$1 and status='pending' returning payload,next_event,failed_events",
      [id],
    );
    if (!row) continue;
    try {
      const messages=row.payload.entry.flatMap(entry=>(entry.messaging??[]).map(event=>({page:entry.id,event})));
      let next=row.next_event;
      let failures=row.failed_events;
      for(;next<messages.length && Date.now()<deadline;next++){
        // One bad event must not suppress a later opt-out in the same envelope.
        try { await ingestFacebookEvent(messages[next].page,messages[next].event); }
        catch { failures++; }
        if((next+1)%20===0) await pool.query(
          "update mori_webhook_events set next_event=$2,failed_events=$3,updated_at=now() where id=$1",
          [id,next+1,failures]);
      }
      const status=next<messages.length?"pending":failures?"failed":"done";
      // Manual replay of a failed envelope starts at zero. Message IDs deduplicate prior successes.
      await pool.query(
        "update mori_webhook_events set status=$2,next_event=$3,failed_events=$4,error=$5,updated_at=now() where id=$1",
        [id,status,status==="failed"?0:next,status==="failed"?0:failures,
          status==="failed"?failures+" events failed. Inspect before replaying.":null]);
      if(status==="done") events++;
    } catch {
      await pool.query("update mori_webhook_events set status='failed',next_event=0,failed_events=0,error='Processing failed. Inspect before replaying.',updated_at=now() where id=$1", [id]);
    }
  }
  return { events };
}

export async function processTouchpointBatch(limit = 50, deadline = Infinity) {
  const pool = currentPool();
  let sent = 0;
  const due = await pool.query<Touchpoint & { tenant_id: string }>(
    `select tp.* from mori_touchpoints tp
      join mori_tenants t on t.id=tp.tenant_id
      join mori_contacts c on c.tenant_id=tp.tenant_id and c.id=tp.contact_id
      join mori_private.page_bots b on b.tenant_id=c.tenant_id and b.page_id=c.page_id
     where t.archived_at is null and b.enabled and tp.status='scheduled'
       and tp.scheduled_at<=now() order by tp.scheduled_at limit $1`, [limit]);
  for (const tp of due.rows) {
    if (Date.now() >= deadline) break;
    const contact = await contactStore(pool, tp.tenant_id, tp.contact_id).read();
    const tenant = (await pool.query<Tenant>("select * from mori_tenants where id=$1", [tp.tenant_id])).rows[0];
    if (!tenant || !contact) continue;
    const active = await pageBot(tenant, contact.page_id);
    const template = active.followup_templates[tp.day_number-1];
    if (!active.bot_enabled || !template) {
      await pool.query("update mori_touchpoints set status='needs_human',reason='Bot, follow-up or subscription inactive' where id=$1 and status='scheduled'",[tp.id]);
      continue;
    }
    const stopped = contact.opted_out || contact.stage === "converted" || ["stopped", "human"].includes(contact.bot_state);
    const permission = messagePermission(contact, "bot", Date.now(), process.env.FACEBOOK_AD_WINDOW_ENABLED === "true");
    if (stopped || !permission.allowed || Date.now() - Date.parse(tp.scheduled_at) > 3 * 3600000) { await pool.query("update mori_touchpoints set status=$2,reason=$3 where id=$1", [tp.id, stopped ? "cancelled" : "needs_human", stopped ? "Contact converted, opted out, or in human care" : !permission.allowed ? permission.reason : "Scheduled time passed by more than three hours"]); continue; }
    const claim = await pool.query("update mori_touchpoints set status='sending' where tenant_id=$1 and contact_id=$2 and id=$3 and status='scheduled' and scheduled_at<=now()", [tp.tenant_id, tp.contact_id, tp.id]);
    if (!claim.rowCount) continue;
    try { await sendMessage(pool, tenant.id, contact, template.replaceAll("{name}",contactFirstName(contact)), "bot"); await pool.query("update mori_touchpoints set status='sent' where id=$1", [tp.id]); sent++; }
    catch { await pool.query("update mori_touchpoints set status='needs_human',reason='Delivery failed or uncertain; inspect before retrying' where id=$1", [tp.id]); }
  }
  return { sent };
}

export async function syncTenantBatch(limit = 3, deadline = Infinity) {
  const pool = currentPool();
  let synced = 0;
  const stale = await pool.query<{id:string;account:string}>(`
    select t.id,r.id account from mori_tenants t join mori_resources r on r.tenant_id=t.id
    left join mori_private.ad_sync_state s on s.tenant_id=t.id and s.account_id=r.id
    where t.archived_at is null and (t.automation_enabled or exists(select from mori_private.page_bots pb where pb.tenant_id=t.id and pb.enabled))
      and r.type='ad_account' and r.status='connected' and (s.next_run is null or s.next_run<=now())
    order by s.next_run nulls first,t.id,r.id limit $1`,[limit]);
  for(const {id,account} of stale.rows) {
    if(Date.now()>=deadline) break;
    const tenant=(await pool.query<Tenant>("select * from mori_tenants where id=$1 and archived_at is null",[id])).rows[0];
    if(!tenant) continue;
    await pool.query(`insert into mori_private.ad_sync_state(tenant_id,account_id,next_run)
      values($1,$2,now()+interval '1 hour') on conflict(tenant_id,account_id) do update set next_run=excluded.next_run`,[id,account]);
    try {
      const result=await syncAds(tenant,null,account);
      if(!result.warnings.length && result.ads>0)await optimizeAds(tenant,account);
      await audit(pool,id,null,"facebook.sync_tick",{account});synced++;
    } catch {await audit(pool,id,null,"facebook.sync_failed",{account});}
  }
  return { synced, remaining: stale.rows.length === limit };
}

async function runOnShards<T>(job: () => Promise<T>) {
  const configured = await checkedShards();
  const results = await Promise.allSettled(configured.map(shard => onShard(shard, job)));
  const values = results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  return values.length === 1 ? values[0] : { shards: values };
}

async function runLocal(job: WorkerJob, start:number){
  const deadline=start+235000;
  const db=currentPool();
  if(job==="recover") return withWorkerLock("recover",recoverInterruptedWork);
  const overdue=await db.query("select 1 from mori_private.worker_health where job='recover' and completed_at>now()-interval '10 minutes'");
  if(!overdue.rowCount) await withWorkerLock("recover",recoverInterruptedWork);
  await checkWritable(db);
  if(job==="sync") return withWorkerLock("sync",()=>syncTenantBatch(3,deadline));
  if(job==="touchpoints") return withWorkerLock("touchpoints",()=>processTouchpointBatch(50,deadline));
  const inbound=await withWorkerLock("inbound",()=>processWebhookBatch(100,undefined,start+45000));
  const tasks = [
    processReplies(30,deadline),processReplies(30,deadline),
    ...(job==="due" ? [
      withWorkerLock("touchpoints",()=>processTouchpointBatch(50,deadline)),
      withWorkerLock("sync",()=>syncTenantBatch(3,deadline)),
      processIndexJobs(deadline),
    ]:[])
  ];
  const results=await Promise.allSettled(tasks);
  const failure=results.find(r=>r.status==="rejected");
  if(failure) throw failure.reason;
  if(job==="due") await db.query("insert into mori_private.worker_health(job) values('due') on conflict(job) do update set completed_at=now()");
  return {...inbound,replies:results.slice(0,2).reduce((n,r)=>n+(r.status==="fulfilled"?Number(r.value):0),0),
    jobs:results.slice(2).map(r=>r.status==="fulfilled"?r.value:null)};
}

export async function runWorkerJob(job: WorkerJob = "webhooks", target?:string) {
  const start=Date.now();
  return withinDeadline(start+260000,async()=>{
    if ((!target || target==="primary") && ["webhooks","due","recover"].includes(job))
      await flushWebhookBacklog(start+15000);
    if(target){
      const shard=shardById(target);
      await observeStorage(shard);
      return onShard(shard,()=>runLocal(job,start));
    }
    return runOnShards(()=>runLocal(job,start));
  });
}
export const runTick = () => runWorkerJob("due");
