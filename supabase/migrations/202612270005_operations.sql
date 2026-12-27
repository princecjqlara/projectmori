-- Invalidate conditional reads in the same transaction as the write.
create table mori_private.workspace_versions (
  tenant_id uuid primary key, revision uuid not null default gen_random_uuid()
);
create function mori_private.changed_workspace() returns trigger language plpgsql
security definer set search_path=pg_catalog as $$
begin
  if tg_table_name='mori_tenants' then
    insert into mori_private.workspace_versions(tenant_id)
      select distinct id from changed order by id
      on conflict (tenant_id) do update set revision=gen_random_uuid();
  else
    insert into mori_private.workspace_versions(tenant_id)
      select distinct tenant_id from changed order by tenant_id
      on conflict (tenant_id) do update set revision=gen_random_uuid();
  end if;
  return null;
end $$;
revoke all on function mori_private.changed_workspace() from public,anon,authenticated;
do $$
declare tbl regclass; op text;
begin
  foreach tbl in array array['public.mori_tenants'::regclass,'public.mori_memberships','public.mori_resources',
    'public.mori_assignments','public.mori_contacts','public.mori_contact_shares','public.mori_orders',
    'public.mori_ads','public.mori_spend','public.mori_documents','public.mori_faqs','public.mori_touchpoints',
    'public.mori_messages','public.mori_audit','mori_private.page_bots'] loop
    foreach op in array array['insert','update','delete'] loop
      execute format('create trigger mori_revision_%s after %s on %s referencing %s table as changed
        for each statement execute function mori_private.changed_workspace()',op,op,tbl,
        case when op='delete' then 'old' else 'new' end);
    end loop;
  end loop;
end $$;
create index mori_contacts_seek on public.mori_contacts(tenant_id,first_inquiry_at desc,id desc);
create index mori_contacts_inbox on public.mori_contacts(tenant_id,last_inbound_at desc nulls last,id desc);
create index mori_messages_seek on public.mori_messages(tenant_id,sent_at desc,id desc);
create index mori_thread_seek on public.mori_messages(tenant_id,contact_id,sent_at desc,id desc);
create index mori_audit_contacts on public.mori_audit(tenant_id,(details->>'contact_id'),created_at desc)
  where action like 'contact.%';
create index mori_webhook_cleanup on public.mori_webhook_events(updated_at) where status='done';
create index mori_audit_cleanup on public.mori_audit(created_at);
create index mori_membership_user on public.mori_memberships(user_id,tenant_id);

alter table mori_private.employees add column suspended_at timestamptz;
alter table mori_private.subscriptions add column cost_limit_usd numeric(14,4) check (cost_limit_usd>0);
create table mori_private.plan_history (
  id bigint generated always as identity primary key, tenant_id uuid not null,
  details jsonb not null, recorded_at timestamptz not null default now()
);
create function mori_private.save_plan() returns trigger language plpgsql
security definer set search_path=pg_catalog as $$
begin
  insert into mori_private.plan_history(tenant_id,details) values(new.tenant_id,to_jsonb(new));
  return null;
end $$;
insert into mori_private.plan_history(tenant_id,details) select tenant_id,to_jsonb(s) from mori_private.subscriptions s;
create trigger save_plan after insert or update on mori_private.subscriptions
  for each row execute function mori_private.save_plan();
revoke all on function mori_private.save_plan() from public,anon,authenticated;

alter table mori_private.ai_usage_events add column requested_model text;
create table mori_private.ai_reservations (
  id uuid primary key,tenant_id uuid not null,model text not null,created_at timestamptz not null default now(),
  reserved_usd numeric(14,6), reserved_tokens bigint, expires_at timestamptz not null
);
create index ai_pending on mori_private.ai_reservations(tenant_id,expires_at);
create table mori_private.worker_health (
  job text primary key, completed_at timestamptz not null default now()
);
create table mori_private.ad_observations (
  tenant_id uuid not null, ad_id text not null, day date not null,
  observed_at timestamptz not null default now(),primary key(tenant_id,ad_id,day)
);
create table mori_private.index_jobs (
  tenant_id uuid not null,document_id uuid primary key references public.mori_documents(id) on delete cascade,
  chunks jsonb not null,next_chunk int not null default 0,attempts int not null default 0,
  available_at timestamptz not null default now()
);
create index index_jobs_ready on mori_private.index_jobs(available_at);
create table mori_private.reply_jobs (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,contact_id uuid not null, page_id text not null,
  message_id uuid not null, first_message boolean not null,
  status text not null default 'pending' check(status in ('pending','processing','failed')),
  created_at timestamptz not null default now(), claimed_at timestamptz,
  unique(tenant_id,message_id)
);
create index reply_pending on mori_private.reply_jobs(status,id);
create index reply_order on mori_private.reply_jobs(tenant_id,contact_id,id);
alter table public.mori_webhook_events add column next_event integer not null default 0,
  add column failed_events integer not null default 0;
create table mori_private.client_operations(
  id uuid primary key, actor uuid not null, tenant_id uuid unique not null, business_name text not null,
  completed_at timestamptz
);
do $$
declare tbl text;
begin
  foreach tbl in array array['workspace_versions','plan_history','ai_reservations','worker_health',
      'ad_observations','index_jobs','reply_jobs','client_operations'] loop
    execute format('revoke all on mori_private.%I from public,anon,authenticated',tbl);
    if tbl not in ('workspace_versions','worker_health') then
      execute format('create trigger mori_guard_growth before insert or update on mori_private.%I
        for each statement execute function mori_private.guard_growth()',tbl);
    end if;
  end loop;
end $$;

create table mori_private.ad_sync_state (
  tenant_id uuid not null,account_id text not null,
  oldest_day date, next_run timestamptz not null default now(),
  primary key(tenant_id,account_id),
  foreign key (tenant_id,account_id) references public.mori_resources(tenant_id,id) on delete cascade
);
revoke all on mori_private.ad_sync_state from public,anon,authenticated;
create trigger mori_guard_growth before insert or update on mori_private.ad_sync_state
  for each statement execute function mori_private.guard_growth();
