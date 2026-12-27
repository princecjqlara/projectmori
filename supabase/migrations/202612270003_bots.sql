-- One row per assigned Page. The live revision is immutable until a team
-- member publishes a new snapshot. A newly connected Page never auto-starts.
create table mori_private.page_bots (
  tenant_id uuid not null,
  page_id text not null,
  draft jsonb,
  live jsonb,
  enabled boolean not null default false,
  revision bigint not null default 0,
  version integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, page_id),
  foreign key (tenant_id,page_id) references public.mori_resources(tenant_id,id) on delete cascade,
  check (not enabled or live is not null)
);
create table mori_private.bot_versions (
  tenant_id uuid not null,
  page_id text not null,
  version integer not null,
  config jsonb not null,
  actor_id uuid,
  created_at timestamptz not null default now(),
  primary key (tenant_id,page_id,version),
  foreign key (tenant_id,page_id) references mori_private.page_bots on delete cascade
);
create table mori_private.bot_posts (
  tenant_id uuid not null,
  page_id text not null,
  post_id text not null,
  message text not null,
  permalink text,
  posted_at timestamptz,
  imported_at timestamptz not null default now(),
  primary key (tenant_id,page_id,post_id),
  foreign key (tenant_id,page_id) references mori_private.page_bots on delete cascade
);
create index bot_post_order on mori_private.bot_posts(tenant_id,page_id,posted_at desc,post_id);
create table mori_private.ai_usage_events (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.mori_tenants on delete cascade,
  page_id text,
  contact_id uuid,
  provider text not null,
  model text not null,
  purpose text not null,
  request_id text,
  input_tokens bigint check(input_tokens >= 0),
  output_tokens bigint check(output_tokens >= 0),
  cost_usd numeric check(cost_usd >= 0),
  created_at timestamptz not null default now()
);
create unique index ai_usage_unique on mori_private.ai_usage_events(tenant_id,provider,request_id)
  where request_id is not null;
create index ai_usage_contact on mori_private.ai_usage_events(tenant_id,contact_id) where contact_id is not null;
create index ai_usage_period on mori_private.ai_usage_events(tenant_id,created_at,page_id);

do $$
declare rel regclass;
begin
  foreach rel in array array['mori_private.page_bots'::regclass,'mori_private.bot_versions'::regclass,
      'mori_private.bot_posts'::regclass,'mori_private.ai_usage_events'::regclass]
  loop
    execute format('revoke all on %s from public, anon, authenticated', rel);
    execute format('create trigger mori_guard_growth before insert or update on %s
      for each statement execute function mori_private.guard_growth()', rel);
  end loop;
end $$;

-- Snapshot the library in use at migration. New Pages start with no linked
-- documents. Follow-up jobs still use bot_enabled as a scheduling hint.
insert into mori_private.page_bots(tenant_id,page_id,live,enabled,version)
select t.id,r.id,jsonb_build_object(
  'name',r.name,'fields',t.intake_fields,'followups',t.followup_templates,
  'autofill',t.autofill_enabled,'profile',t.business_profile,
  'answers',coalesce((select jsonb_agg(jsonb_build_object('question',f.question,
    'answer',f.answer,'faqId',f.id) order by f.question) from
      (select * from public.mori_faqs where tenant_id=t.id and active order by question limit 100) f),'[]'),
  'documents',coalesce((select jsonb_agg(d.id) from public.mori_documents d
    where d.tenant_id=t.id and d.status='ready'),'[]')
),t.bot_enabled and r.status='connected',1
from public.mori_resources r join public.mori_tenants t on t.id=r.tenant_id where r.type='page';
insert into mori_private.bot_versions(tenant_id,page_id,version,config)
select tenant_id,page_id,version,live from mori_private.page_bots;

create function mori_private.provision_bot() returns trigger language plpgsql
security definer set search_path=pg_catalog as $$
begin
  if new.type='page' and new.status='connected' then
    insert into mori_private.page_bots(tenant_id,page_id)
      values(new.tenant_id,new.id) on conflict do nothing;
  elsif new.type='page' then
    update mori_private.page_bots set enabled=false,revision=revision+1,updated_at=now()
      where tenant_id=new.tenant_id and page_id=new.id and enabled;
  end if;
  return new;
end $$;
revoke all on function mori_private.provision_bot() from public, anon, authenticated;
create trigger mori_provision_bot after insert or update of status on public.mori_resources
  for each row execute function mori_private.provision_bot();
