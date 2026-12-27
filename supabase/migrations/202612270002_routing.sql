-- Store each database's own quota and keep its statement-level stop guard.
alter table mori_private.storage
  drop constraint storage_stop_bytes_check,
  add column quota_bytes bigint not null default 500000000 check (quota_bytes between 1000000 and 9007199254740991),
  add column accept_new boolean not null default true,
  add column verified_backup_at timestamptz,
  add constraint storage_stop_guard check (stop_bytes between 1 and (quota_bytes * 9 / 10));

create table mori_private.storage_samples (
  sample_day date primary key default ((now() at time zone 'UTC')::date),
  bytes bigint not null check(bytes>=0)
);
revoke all on mori_private.storage_samples from public,anon,authenticated;
create trigger mori_guard_growth before insert or update on mori_private.storage_samples
  for each statement execute function mori_private.guard_growth();

-- Authenticated transactions cannot read private configuration.
create function public.mori_storage_blocked() returns boolean stable language sql
  security definer set search_path = pg_catalog as $$
  select coalesce((select pg_database_size(current_database()) >= stop_bytes
    from mori_private.storage),true)
$$;
revoke all on function public.mori_storage_blocked() from public,anon;
grant execute on function public.mori_storage_blocked() to authenticated;

-- Only the primary's directory is authoritative. No connection strings are stored here.
create table mori_private.tenant_routes (
  tenant_id uuid primary key,
  shard_id text not null check (shard_id ~ '^[a-z][a-z0-9_-]{0,30}$'),
  status text not null default 'active' check (status in ('active','frozen')),
  epoch bigint not null default 1 check (epoch > 0),
  changed_at timestamptz not null default now()
);
create index tenant_routes_shard on mori_private.tenant_routes(shard_id);
create table mori_private.membership_routes (
  user_id uuid not null,
  tenant_id uuid not null references mori_private.tenant_routes(tenant_id),
  primary key (user_id,tenant_id)
);
create index membership_routes_tenant on mori_private.membership_routes(tenant_id);
create table mori_private.retired_tenants (
  tenant_id uuid primary key,
  retired_at timestamptz not null default now()
);
revoke all on mori_private.membership_routes, mori_private.retired_tenants from public,anon,authenticated;
create table mori_private.page_routes (
  page_id text primary key,
  tenant_id uuid not null references mori_private.tenant_routes(tenant_id),
  transferred_at timestamptz,
  active boolean not null default false
);
-- Historical references (messages, contacts, ads) stay in the original client.
alter table public.mori_resources add column connected_since timestamptz;
drop index public.mori_one_workspace_per_page;
create unique index mori_one_workspace_per_page on public.mori_resources(id)
  where type='page' and status<>'transferred';
create index page_routes_tenant on mori_private.page_routes(tenant_id);
create table mori_private.facebook_candidates (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  user_id uuid not null,
  facebook_id text not null,
  kind text not null check (kind in ('page','ad_account')),
  name text not null,
  token_encrypted text not null,
  currency text,
  timezone text,
  expires_at timestamptz not null default now() + interval '24 hours',
  unique (org_id,user_id,kind,facebook_id)
);
create index facebook_candidates_expiry on mori_private.facebook_candidates(expires_at);
create table mori_private.webhook_backlog (
  id text primary key,
  tenant_id uuid not null references mori_private.tenant_routes(tenant_id),
  payload_encrypted text not null,
  created_at timestamptz not null default now(),
  retry_at timestamptz not null default now(),
  attempts int not null default 0
);
create index webhook_backlog_due on mori_private.webhook_backlog(retry_at);
revoke all on mori_private.tenant_routes, mori_private.page_routes,
  mori_private.facebook_candidates, mori_private.webhook_backlog from public,anon,authenticated;

create function mori_private.route_local_tenant() returns trigger language plpgsql
  security definer set search_path = pg_catalog as $$
begin
  insert into mori_private.tenant_routes(tenant_id,shard_id) values(new.id,'primary');
  return new;
end $$;
revoke all on function mori_private.route_local_tenant() from public,anon,authenticated;
create function mori_private.route_local_membership() returns trigger language plpgsql
  security definer set search_path = pg_catalog as $$
begin
  if tg_op='DELETE' then
    delete from mori_private.membership_routes where tenant_id=old.tenant_id and user_id=old.user_id;
    return old;
  end if;
  insert into mori_private.membership_routes(user_id,tenant_id) values(new.user_id,new.tenant_id) on conflict do nothing;
  return new;
end $$;
revoke all on function mori_private.route_local_membership() from public,anon,authenticated;
do $$
declare
  item text;
begin
  if (select shard_id = 'primary' from mori_private.storage) then
    insert into mori_private.tenant_routes(tenant_id,shard_id) select id,'primary' from public.mori_tenants;
    insert into mori_private.membership_routes(user_id,tenant_id) select user_id,tenant_id from public.mori_memberships;
    insert into mori_private.page_routes(page_id,tenant_id,active)
      select id,tenant_id,status='connected' from public.mori_resources where type='page';
    create trigger mori_tenant_route_insert after insert on public.mori_tenants
      for each row execute function mori_private.route_local_tenant();
    create trigger mori_membership_route_change after insert or delete on public.mori_memberships
      for each row execute function mori_private.route_local_membership();
  end if;
  foreach item in array array['tenant_routes','membership_routes','page_routes','facebook_candidates','webhook_backlog'] loop
    execute format('create trigger mori_guard_growth before insert or update on mori_private.%I
      for each statement execute function mori_private.guard_growth()', item);
  end loop;
end $$;
