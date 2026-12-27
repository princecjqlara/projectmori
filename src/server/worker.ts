import { contactFirstName } from "@/lib/contact-details";
import { checkedShards, checkWritable, flushWebhookBacklog } from "./workspace-shards";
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
      await pool.query<Tenant>("select * from mori_tenants where id=$1 and archived_at is null", [
        tenantId,
      ])
    ).rows[0];
    if (!tenant) continue;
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
    const result = await transaction(async (db) => {
      // Serialize incoming messages for this Page-scoped identity.
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [
        `${tenantId}:${pageId}:${event.sender!.id}`,
      ]);
      const prior = (
        await db.query<Contact>(
          "select * from mori_contacts where tenant_id=$1 and page_id=$2 and external_id=$3",
          [tenantId, pageId, event.sender!.id],
        )
      ).rows[0];
      const adOpened =
        (!prior || Date.parse(instant) < Date.parse(prior.first_inquiry_at)) &&
        !!event.message &&
        !!referral?.ad_id &&
        referral.source === "ADS";
      const { rows } = await db.query<Contact>(
        "insert into mori_contacts (tenant_id,page_id,external_id,source,source_ad_id,first_inquiry_at,last_inbound_at,ad_window_opened_at) values ($1,$2,$3,'messenger',$4,$5,$5,$6) on conflict (tenant_id,page_id,external_id) do update set last_inbound_at=greatest(mori_contacts.last_inbound_at,excluded.last_inbound_at),source_ad_id=case when excluded.first_inquiry_at<mori_contacts.first_inquiry_at then excluded.source_ad_id else mori_contacts.source_ad_id end,ad_window_opened_at=case when excluded.first_inquiry_at<mori_contacts.first_inquiry_at then excluded.ad_window_opened_at else mori_contacts.ad_window_opened_at end,first_inquiry_at=least(mori_contacts.first_inquiry_at,excluded.first_inquiry_at) returning *",
        [
          tenantId,
          pageId,
          event.sender!.id,
          referral?.source === "ADS" ? referral.ad_id || null : null,
          instant,
          adOpened ? instant : null,
        ],
      );
      const contact = rows[0];
      const stored = await db.query(
        "insert into mori_messages (tenant_id,contact_id,direction,sender,text,sent_at,external_id,media_url,media_type) values ($1,$2,'inbound','contact',$3,$4,$5,$6,$7) on conflict (tenant_id,external_id) do nothing returning id",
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
      return {
        contact,
        fresh:
          !!stored.rowCount &&
          (!prior?.last_inbound_at ||
            Date.parse(instant) >= Date.parse(prior.last_inbound_at)),
        first: !prior,
      };
    });
    if (result.fresh) {
      let current = result.contact;
      const active = await pageBot(tenant, pageId);
      if (
        active.autofill_enabled &&
        !isOptOutMessage(event.message?.text || event.postback?.title || "")
      ) {
        try {
          current = (await autofillContact(active, current)).contact;
        } catch {
          await audit(pool, tenantId, null, "contact.autofill_failed", {
            contact_id: current.id,
          });
        }
      }
      try {
        await withUsage({tenant:tenantId, page:pageId, contact:current.id, purpose:"bot"}, () => botReply(
          active,
          current,
          event.message?.text || event.postback?.title || "",
          result.first,
        ));
      } catch {
        await pool.query(
          "update mori_contacts set bot_state='human' where tenant_id=$1 and id=$2",
          [tenantId, result.contact.id],
        );
        await audit(pool, tenantId, null, "bot.error_handoff", {
          contact_id: result.contact.id,
        });
      }
      if (event.message && !isOptOutMessage(event.message.text || ""))
        await syncContactProfile(tenantId, current.id).catch(() => {});
    }
  }
}
type WorkerJob = "recover" | "webhooks" | "touchpoints" | "sync" | "due";

async function withWorkerLock<T>(job: () => Promise<T>): Promise<T | { busy: true }> {
  const pool = currentPool();
  const lock = await pool.connect();
  let discard = true;
  try {
    const acquired = (await lock.query("select pg_try_advisory_lock(hashtext('mori_worker')) as ok")).rows[0].ok;
    if (!acquired) {
      discard = false;
      return { busy: true };
    }
    try { return await job(); }
    finally {
      await lock.query("select pg_advisory_unlock(hashtext('mori_worker'))");
      discard = false;
    }
  } finally {
    lock.release(discard);
  }
}

export async function recoverInterruptedWork() {
  const pool = currentPool();
  // Retention: these tables grow on every sync/served request; sweep them each tick.
  await pool.query("delete from mori_sync_changes where occurred_at<now()-interval '7 days'");
  await pool.query("delete from mori_sync_idempotency where expires_at is not null and expires_at<now()");
  await pool.query("delete from mori_webhook_events where status='done' and updated_at<now()-interval '7 days'");
  await pool.query("delete from mori_audit where created_at<now()-interval '90 days'");
  await pool.query("delete from mori_referrals where occurred_at<now()-interval '30 days'");
  await checkWritable(pool);
  await pool.query("update mori_touchpoints set status='needs_human',reason='Worker interrupted; check delivery before retrying' where status='sending' and scheduled_at<now()-interval '15 minutes'");
  await pool.query("update mori_webhook_events set status='failed',error='Worker interrupted; inspect messages before replaying' where status='processing' and updated_at<now()-interval '15 minutes'");
  await pool.query("update mori_messages set status='needs_review' where direction='outbound' and status='sending' and sent_at<now()-interval '15 minutes'");
  return { recovered: true };
}

export async function processWebhookBatch(limit = 50, eventId?: string, deadline = Infinity) {
  const pool = currentPool();
  let events = 0;
  const pending = await pool.query<{ id: string; payload: Payload }>("select id,payload from mori_webhook_events where status='pending' and ($2::text is null or id=$2) order by created_at limit $1", [limit, eventId ?? null]);
  for (const row of pending.rows) {
    if (Date.now() >= deadline) break;
    const claim = await pool.query("update mori_webhook_events set status='processing',attempts=attempts+1,updated_at=now() where id=$1 and status='pending'", [row.id]);
    if (!claim.rowCount) continue;
    try { for (const entry of row.payload.entry) for (const event of entry.messaging || []) await ingestFacebookEvent(entry.id, event); await pool.query("update mori_webhook_events set status='done',updated_at=now() where id=$1", [row.id]); events++; }
    catch { await pool.query("update mori_webhook_events set status='failed',error='Processing failed; inspect before replaying',updated_at=now() where id=$1", [row.id]); }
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
  // Bounded per call: one tenant's ad sync can take tens of seconds on Facebook.
  // Ordered by the oldest successful tick so every tenant eventually gets a turn.
  const stale = await pool.query<{ id: string }>(
    `select t.id from mori_tenants t left join mori_audit a
       on a.tenant_id=t.id and a.action in ('facebook.sync_tick','facebook.sync_failed')
     where t.archived_at is null and (t.automation_enabled or t.bot_enabled)
       and exists(select 1 from mori_resources r where r.tenant_id=t.id and r.type='ad_account' and r.status='connected')
     group by t.id having max(a.created_at) is null or max(a.created_at)<now()-interval '1 hour'
     order by max(a.created_at) nulls first limit $1`,
    [limit],
  );
  for (const { id: tenantId } of stale.rows) {
    if (Date.now() >= deadline) break;
    const tenant = (await pool.query<Tenant>("select * from mori_tenants where id=$1", [tenantId])).rows[0];
    if (!tenant) continue;
    try { await syncAds(tenant, null); await optimizeAds(tenant); await audit(pool, tenant.id, null, "facebook.sync_tick"); synced++; }
    catch { await audit(pool, tenant.id, null, "facebook.sync_failed"); }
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

export async function runWorkerJob(job: WorkerJob = "webhooks") {
  if (job === "webhooks" || job === "due" || job === "recover") await flushWebhookBacklog();
  const start = Date.now();
  const deadline = start + 180_000;
  return runOnShards(() => withWorkerLock(async () => {
    if (job === "recover") return recoverInterruptedWork();
    await checkWritable(currentPool());
    if (job === "webhooks") return processWebhookBatch(50, undefined, deadline);
    if (job === "touchpoints") return processTouchpointBatch(50, deadline);
    if (job === "due") {
      const webhooks = await processWebhookBatch(50, undefined, start + 90_000);
      const touchpoints = await processTouchpointBatch(50, start + 150_000);
      const sync = await syncTenantBatch(3, deadline);
      return { ...webhooks, ...touchpoints, ...sync };
    }
    return syncTenantBatch(3, deadline);
  }));
}

export async function runTick() {
  await flushWebhookBacklog();
  return runOnShards(() => withWorkerLock(async () => {
    await recoverInterruptedWork();
    const webhooks = await processWebhookBatch(20);
    const touchpoints = await processTouchpointBatch(20);
    const sync = await syncTenantBatch(2);
    return { events: webhooks.events, sent: touchpoints.sent, synced: sync.synced };
  }));
}
