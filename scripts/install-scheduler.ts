import { config } from "dotenv";
import { sign } from "../src/server/crypto";
config({ path: ".env.local", quiet: true });

// Supabase only. Install on each shard so idle databases do not wake Vercel.
async function main() {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.trim().length < 16 || process.env.APP_URL !== "https://moriworkspace.vercel.app")
    throw new Error("Check APP_URL and CRON_SECRET.");
  const { shards, closePools, onShard, transaction } = await import("../src/server/db");
  try {
    const shard = shards.find(s => s.id === (process.argv[2] ?? "primary"));
    if (!shard) throw new Error("Unknown shard");
    await onShard(shard, () => transaction(async db => {
      await db.query("set local lock_timeout='5s'");
      await db.query("select pg_advisory_xact_lock(hashtext('mori_install_scheduler'))");
      const result = await db.query("select shard_id from mori_private.storage");
      if (result.rows[0]?.shard_id !== shard.id) throw new Error("Incorrect database");
      await db.query("create extension if not exists pg_cron");
      await db.query("create extension if not exists pg_net");
      // pg_net's request queue can be readable by other roles. Only queue
      // a single-use ticket for the due job. Never queue the bearer secret.
      const unsafe = await db.query(`select 1 from (values ('anon'),('authenticated')) as r(role)
        where has_schema_privilege(role,'mori_private','usage')
           or has_table_privilege(role,'vault.decrypted_secrets','select')`);
      if (unsafe.rowCount) throw new Error("Review private schema or Vault permissions");
      const key = sign("mori:due:" + shard.id, secret);
      const old = await db.query("select id from vault.secrets where name='mori_due_key'");
      if (old.rowCount) await db.query("select vault.update_secret($1,$2)", [old.rows[0].id, key]);
      else await db.query("select vault.create_secret($1,'mori_due_key')", [key]);
      await db.query(`
        create table if not exists mori_private.dispatch_tickets (
          id uuid primary key, expires_at timestamptz not null
        );
        revoke all on mori_private.dispatch_tickets from public,anon,authenticated;
        create or replace function mori_private.dispatch_due() returns bigint
        language plpgsql security invoker set search_path = pg_catalog as $$
        declare credential text; ticket uuid; label text;
        begin
          delete from mori_private.dispatch_tickets where expires_at<=now();
          if extract(minute from now())=0 then
            delete from cron.job_run_details where jobid in
              (select jobid from cron.job where jobname='mori-dispatch-due')
              and end_time<now()-interval '7 days';
          end if;
          if not exists(select 1 from public.mori_webhook_events where status='pending')
            and not exists(select 1 from mori_private.reply_jobs where status='pending')
            and not exists(select 1 from mori_private.index_jobs q join public.mori_tenants t on t.id=q.tenant_id where q.available_at<=now() and t.archived_at is null)
            and exists(select 1 from mori_private.worker_health where job='recover' and completed_at>now()-interval '10 minutes')
            and not exists(select 1 from mori_private.webhook_backlog where retry_at<=now())
            and not exists(select 1 from public.mori_touchpoints p join public.mori_tenants t on t.id=p.tenant_id
                           join public.mori_contacts c on c.tenant_id=p.tenant_id and c.id=p.contact_id
                           join mori_private.page_bots b on b.tenant_id=c.tenant_id and b.page_id=c.page_id
                           where p.status='scheduled' and p.scheduled_at<=now() and b.enabled and t.archived_at is null)
            and not exists(select 1 from public.mori_tenants t join public.mori_resources r on r.tenant_id=t.id
                           where t.archived_at is null and (t.automation_enabled or exists(select from mori_private.page_bots pb where pb.tenant_id=t.id and pb.enabled)) and r.type='ad_account' and r.status='connected'
                           and not exists(select 1 from mori_private.ad_sync_state a where a.tenant_id=t.id
                             and a.account_id=r.id and a.next_run>now()))
          then return null; end if;
          select decrypted_secret into strict credential from vault.decrypted_secrets where name='mori_due_key';
          select shard_id into strict label from mori_private.storage;
          ticket := gen_random_uuid();
          insert into mori_private.dispatch_tickets values(ticket,now()+interval '90 seconds');
          return net.http_post(url:='https://moriworkspace.vercel.app/api/worker?job=due',
            headers:=jsonb_build_object('Authorization','MoriDue '||label||'.'||ticket::text||'.'||
              encode(extensions.hmac(ticket::text,credential,'sha256'),'hex')),timeout_milliseconds:=295000);
        end $$;
        revoke all on function mori_private.dispatch_due() from public,anon,authenticated;
        select cron.schedule('mori-dispatch-due','* * * * *','select mori_private.dispatch_due()');
      `);
    }));
    console.log("Installed minute checks for due jobs on", shard.id);
  } finally { await closePools(); }
}
main().catch(error => {
  console.error("Scheduler setup failed", error.code || "check configuration, privileges and target");
  process.exitCode = 1;
});
