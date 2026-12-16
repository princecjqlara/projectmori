-- The standard migration runner sets mori.shard_id on each connection.
-- A plain SQL installation is always a primary.
create schema if not exists mori_private;
revoke all on schema mori_private from public, anon, authenticated;
create table mori_private.storage (
  singleton boolean primary key default true check (singleton),
  shard_id text not null check (shard_id ~ '^[a-z][a-z0-9_-]{0,30}$'),
  stop_bytes bigint not null default 450000000 check (stop_bytes between 1 and 450000000)
);
revoke all on mori_private.storage from public, anon, authenticated;
insert into mori_private.storage (shard_id)
values (coalesce(nullif(current_setting('mori.shard_id', true), ''), 'primary'));

-- Auth runs only on the primary project. A secondary stores UUID references
-- to verified primary identities, never a second login or password.
do $$
begin
  if (select shard_id <> 'primary' from mori_private.storage) then
    if exists (select from public.mori_tenants) then
      raise exception 'Initialize a secondary on an empty database';
    end if;
    create table mori_private.identities (id uuid primary key);
    revoke all on mori_private.identities from public, anon, authenticated;
    alter table public.mori_memberships
      drop constraint mori_memberships_user_id_fkey,
      add foreign key (user_id) references mori_private.identities(id);
    alter table public.mori_resources
      drop constraint mori_resources_connected_by_fkey,
      add foreign key (connected_by) references mori_private.identities(id);
  end if;
end $$;

-- Check before each statement, including direct authenticated writes, privileged
-- jobs and sync triggers. Deletes remain available for retention and cleanup.
create function mori_private.guard_growth() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
declare
  ceiling bigint;
begin
  select stop_bytes into strict ceiling from mori_private.storage;
  if pg_database_size(current_database()) >= ceiling then
    raise exception using errcode = 'PM450', message = 'Workspace storage limit reached';
  end if;
  return null;
end $$;
revoke all on function mori_private.guard_growth() from public, anon, authenticated;

do $$
declare
  relation regclass;
begin
  for relation in
    select c.oid::regclass from pg_class c join pg_namespace n on c.relnamespace=n.oid
    where n.nspname='public' and c.relkind='r' and c.relname ~ '^mori_'
      and c.relname <> 'mori_migrations'
  loop
    execute format('create trigger mori_guard_growth before insert or update on %s
      for each statement execute function mori_private.guard_growth()', relation);
  end loop;
end $$;
