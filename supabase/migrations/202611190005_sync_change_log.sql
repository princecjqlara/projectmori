-- Durable, tenant-scoped primitives for replayable external sync work.
create table if not exists public.mori_sync_changes (
  tenant_id uuid not null references public.mori_tenants(id) on delete cascade,
  sequence bigint generated always as identity,
  entity_type text not null check (entity_type in ('resource','ad','spend')),
  entity_id text not null,
  operation text not null check (operation in ('upsert','delete')),
  payload jsonb,
  occurred_at timestamptz not null default now(),
  primary key (tenant_id, sequence)
);

create index if not exists mori_sync_changes_replay
  on public.mori_sync_changes (tenant_id, sequence);
create index if not exists mori_sync_changes_entity
  on public.mori_sync_changes (tenant_id, entity_type, entity_id, sequence);

create table if not exists public.mori_sync_idempotency (
  tenant_id uuid not null references public.mori_tenants(id) on delete cascade,
  idempotency_key text not null,
  operation text not null,
  status text not null default 'processing'
    check (status in ('processing','completed','failed')),
  response jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz,
  primary key (tenant_id, idempotency_key),
  check (length(idempotency_key) between 1 and 255)
);

create index if not exists mori_sync_idempotency_expiry
  on public.mori_sync_idempotency (expires_at)
  where expires_at is not null;

create or replace function public.mori_sync_change_trigger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    insert into public.mori_sync_changes
      (tenant_id, entity_type, entity_id, operation, payload)
    values
      (old.tenant_id, TG_ARGV[0],
       case when TG_ARGV[0] = 'spend'
         then (to_jsonb(old)->>'ad_id') || ':' || (to_jsonb(old)->>'day')
         else to_jsonb(old)->>'id' end,
       'delete', to_jsonb(old));
    return old;
  end if;

  insert into public.mori_sync_changes
    (tenant_id, entity_type, entity_id, operation, payload)
  values
    (new.tenant_id, TG_ARGV[0],
     case when TG_ARGV[0] = 'spend'
       then (to_jsonb(new)->>'ad_id') || ':' || (to_jsonb(new)->>'day')
       else to_jsonb(new)->>'id' end,
     'upsert', to_jsonb(new));
  return new;
end
$$;

revoke all on function public.mori_sync_change_trigger() from public;

drop trigger if exists mori_resource_sync_change on public.mori_resources;
create trigger mori_resource_sync_change
  after insert or update or delete on public.mori_resources
  for each row execute function public.mori_sync_change_trigger('resource');

drop trigger if exists mori_ad_sync_change on public.mori_ads;
create trigger mori_ad_sync_change
  after insert or update or delete on public.mori_ads
  for each row execute function public.mori_sync_change_trigger('ad');

drop trigger if exists mori_spend_sync_change on public.mori_spend;
create trigger mori_spend_sync_change
  after insert or update or delete on public.mori_spend
  for each row execute function public.mori_sync_change_trigger('spend');

alter table public.mori_sync_changes enable row level security;
alter table public.mori_sync_idempotency enable row level security;
revoke all on public.mori_sync_changes, public.mori_sync_idempotency from anon, authenticated;
