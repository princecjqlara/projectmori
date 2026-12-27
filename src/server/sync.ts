import { DateTime } from "luxon";
import { graph, graphPages } from "./facebook";
import { decrypt } from "./crypto";
import { currentPool, transaction, audit } from "./db";
import { evaluateAd, indexCohorts, moneyMinor } from "@/lib/domain";
import type { Tenant, Ad, Contact, Order, AdSpend } from "@/lib/types";
type Account = {
  id: string;
  token_encrypted: string;
  currency: string;
  timezone: string;
};
type RemoteAd = {
  id: string;
  name: string;
  effective_status: string;
  creative?: { name?: string; thumbnail_url?: string };
  adset?: { daily_budget?: string };
};
type Insight = {
  ad_id: string;
  date_start: string;
  spend: string;
  impressions?: string;
  clicks?: string;
};
export async function syncAds(tenant: Tenant, actorId: string | null, accountId?:string) {
  const pool = currentPool();
  const { rows: accounts } = await pool.query<Account>(
    `select id,token_encrypted,currency,timezone from mori_resources r
     where tenant_id=$1 and ($3::text is null or r.id=$3) and type='ad_account' and status='connected' and
       ($2::uuid is null or exists (
         select from mori_memberships m where m.tenant_id=r.tenant_id and m.user_id=$2
           and (m.role='head' or (m.role='admin' and exists (
             select from mori_assignments a where a.tenant_id=r.tenant_id and a.user_id=$2 and a.resource_id=r.id)))))`,
    [tenant.id,actorId,accountId??null],
  );
  let adCount = 0,
    days = 0;
  const warnings: string[] = [];
  for (const account of accounts) {
    // Daily ad spend must share the reporting timezone and currency; never silently mix them.
    if (
      account.currency !== tenant.currency ||
      account.timezone !== tenant.timezone
    ) {
      warnings.push(
        `${account.id}: currency/timezone differs from the workspace. Align it before syncing.`,
      );
      continue;
    }
    const token = decrypt(account.token_encrypted);
    const ads = await graphPages<RemoteAd>(`${account.id}/ads`, token, {
      fields:
        "id,name,effective_status,creative{name,thumbnail_url},adset{daily_budget}",
    });
    const today = DateTime.now().setZone(tenant.timezone);
    const {rows:[state]}=await pool.query("select oldest_day from mori_private.ad_sync_state where tenant_id=$1 and account_id=$2",[tenant.id,account.id]);
    const range=(since:string,until:string)=>graphPages<Insight>(account.id+"/insights",token,{
      fields:"ad_id,date_start,spend,impressions,clicks",level:"ad",time_increment:"1",
      time_range:JSON.stringify({since,until})
    });
    // Refresh current figures every pass and resume older history in bounded slices.
    const recent=today.minus({days:3}).toISODate()!;
    const insights=await range(recent,today.toISODate()!);
    const floor=today.minus({days:90}).toISODate()!;
    let oldest=state?.oldest_day && state.oldest_day<recent?state.oldest_day:recent;
    if(oldest>floor){
      const end=DateTime.fromISO(oldest,{zone:tenant.timezone});
      const from=end.minus({days:7}).toISODate()!;
      const start=from<floor?floor:from;
      insights.push(...await range(start,end.minus({days:1}).toISODate()!));
      oldest=start;
    }
    const adIds = new Set(ads.map((a) => a.id));
    await transaction(async (db) => {
      // Batch writes: one multi-row insert each instead of a round trip per row.
      if (ads.length)
        await db.query(
          `insert into mori_ads (tenant_id,id,account_id,name,creative_name,thumbnail_url,status,daily_budget_minor)
           select $1,* from unnest($2::text[],$3::text[],$4::text[],$5::text[],$6::text[],$7::text[],$8::bigint[])
           on conflict (tenant_id,id) do update set name=excluded.name,creative_name=excluded.creative_name,thumbnail_url=excluded.thumbnail_url,status=excluded.status,daily_budget_minor=excluded.daily_budget_minor,updated_at=now()`,
          [
            tenant.id,
            ads.map((ad) => ad.id),
            ads.map((ad) => account.id),
            ads.map((ad) => ad.name),
            ads.map((ad) => ad.creative?.name || ad.name),
            ads.map((ad) => ad.creative?.thumbnail_url || null),
            ads.map((ad) => ad.effective_status),
            ads.map((ad) => (ad.adset?.daily_budget ? Number(ad.adset.daily_budget) : null)),
          ],
        );
      const spendRows = insights.filter((row) => {
        if (!adIds.has(row.ad_id)) {
          warnings.push(`Skipped spend for unavailable ad ${row.ad_id}.`);
          return false;
        }
        return true;
      });
      if (spendRows.length)
        await db.query(
          `insert into mori_spend (tenant_id,ad_id,day,spend_minor,impressions,clicks)
           select $1,* from unnest($2::text[],$3::date[],$4::bigint[],$5::bigint[],$6::bigint[])
           on conflict (tenant_id,ad_id,day) do update set
             spend_minor=excluded.spend_minor,impressions=excluded.impressions,clicks=excluded.clicks,updated_at=now()
           where (mori_spend.spend_minor,mori_spend.impressions,mori_spend.clicks)
             is distinct from (excluded.spend_minor,excluded.impressions,excluded.clicks)`,
          [
            tenant.id,
            spendRows.map((row) => row.ad_id),
            spendRows.map((row) => row.date_start),
            spendRows.map((row) => moneyMinor(row.spend)),
            spendRows.map((row) => Number(row.impressions || 0)),
            spendRows.map((row) => Number(row.clicks || 0)),
          ],
        );
      // Only rows actually present in this completed observation may drive automation.
      await db.query("delete from mori_private.ad_observations o using mori_ads a where a.tenant_id=$1 and a.account_id=$2 and o.tenant_id=a.tenant_id and o.ad_id=a.id",[tenant.id,account.id]);
      const observed=spendRows.filter(r=>r.date_start>=recent);
      if(observed.length) await db.query(`insert into mori_private.ad_observations(tenant_id,ad_id,day)
        select $1,* from unnest($2::text[],$3::date[])`,[tenant.id,observed.map(r=>r.ad_id),observed.map(r=>r.date_start)]);
      await db.query(`insert into mori_private.ad_sync_state as s(tenant_id,account_id,oldest_day,next_run)
        values($1,$2,$3,now()+case when $3::date>$4::date then interval '5 minutes' else interval '1 hour' end)
        on conflict(tenant_id,account_id) do update set oldest_day=least(s.oldest_day,excluded.oldest_day),next_run=excluded.next_run`,
        [tenant.id,account.id,oldest,floor]);
      days += spendRows.length;
      await audit(db, tenant.id, actorId, "facebook.ads_synced", {
        account_id: account.id,
        ads: ads.length,
        days: spendRows.length,
      });
    });
    adCount += ads.length;
  }
  return { ads: adCount, days, warnings };
}
export async function optimizeAds(tenant: Tenant, accountId?:string) {
  const pool = currentPool();
  if (!tenant.automation_enabled) return 0;
  const { rows: ads } = await pool.query<Ad>(
    "select * from mori_ads where tenant_id=$1 and automation_enabled=true and status='ACTIVE' and ($2::text is null or account_id=$2)",
    [tenant.id,accountId??null],
  );
  if (!ads.length) return 0;
  // Only the columns the cohort math reads, and only the rows it can use:
  // spend for these ads in the last 3 days, contacts attributed to them.
  const adIds = ads.map((ad) => ad.id);
  const { rows: spend } = await pool.query<AdSpend>(
    "select id,ad_id,day,spend_minor,impressions,clicks from mori_spend where tenant_id=$1 and ad_id=any($2::text[]) and day>=(now() at time zone $3)::date-3",
    [tenant.id, adIds, tenant.timezone],
  );
  const { rows: contacts } = await pool.query<Contact>(
    "select * from mori_contacts where tenant_id=$1 and source_ad_id=any($2::text[])",
    [tenant.id, adIds],
  );
  const { rows: orders } = await pool.query<Order>(
    "select id,contact_id,amount_minor,status,currency,notes,created_at,paid_at from mori_orders where tenant_id=$1",
    [tenant.id],
  );
  let paused = 0;
  const index = indexCohorts(contacts, orders, spend, tenant);
  for (const ad of ads) {
    const decision = evaluateAd(
      ad,
      spend,
      contacts,
      orders,
      tenant,
      DateTime.now().setZone(tenant.timezone).toISODate()!,
      index,
    );
    if (decision.action !== "pause") continue;
    const { rows } = await pool.query<Account>(
      "select id,token_encrypted,currency,timezone from mori_resources where tenant_id=$1 and id=$2 and status='connected'",
      [tenant.id, ad.account_id],
    );
    if (
      !rows[0] ||
      rows[0].currency !== tenant.currency ||
      rows[0].timezone !== tenant.timezone
    )
      continue;
    // Recheck both opt-in switches at the moment the external action is about to run.
    const enabled = await pool.query(
      "select a.id from mori_ads a join mori_tenants t on t.id=a.tenant_id where a.tenant_id=$1 and a.id=$2 and a.automation_enabled=true and t.archived_at is null and t.automation_enabled=true and a.status='ACTIVE'",
      [tenant.id, ad.id],
    );
    if (!enabled.rowCount) continue;
    // Require a successful current sync; stale spend must never trigger a budget action.
    const fresh = await pool.query(
      "select count(distinct day)::int as n from mori_private.ad_observations where tenant_id=$1 and ad_id=$2 and day between (now() at time zone $3)::date-3 and (now() at time zone $3)::date-1 and observed_at > now()-interval '2 hours'",
      [tenant.id, ad.id, tenant.timezone],
    );
    if (fresh.rows[0].n !== 3) continue;
    await graph(
      ad.id,
      decrypt(rows[0].token_encrypted),
      { status: "PAUSED" },
      "POST",
    );
    await pool.query(
      "update mori_ads set status='PAUSED' where tenant_id=$1 and id=$2",
      [tenant.id, ad.id],
    );
    await audit(pool, tenant.id, null, "ad.auto_paused", {
      ad_id: ad.id,
      ...decision,
    });
    paused++;
  }
  return paused;
}
