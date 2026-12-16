-- Planning metadata only. No rewrites, triggers or routing changes on CRM tables.
create schema if not exists mori_private;
revoke all on schema mori_private from public, anon, authenticated;

-- First 12 bits of SHA-256 over two UUIDs in network byte order.
create or replace function mori_private.contact_bucket_v1(tenant uuid, contact uuid)
returns integer language sql immutable strict parallel safe
set search_path = pg_catalog
as $$
  select (get_byte(digest, 0) << 4) | (get_byte(digest, 1) >> 4)
  from (select sha256(uuid_send(tenant) || uuid_send(contact)) as digest) d
$$;
revoke all on function mori_private.contact_bucket_v1(uuid,uuid) from public, anon, authenticated;

create table if not exists mori_private.contact_placement (
  bucket integer primary key check (bucket between 0 and 4095),
  owner_id text not null default 'primary' check (owner_id ~ '^[a-z][a-z0-9_-]{0,62}$'),
  target_id text check (target_id ~ '^[a-z][a-z0-9_-]{0,62}$' and target_id <> owner_id),
  phase text not null default 'stable' check (phase in ('stable','copying','verifying','frozen')),
  epoch bigint not null default 1 check (epoch > 0),
  check ((phase = 'stable') = (target_id is null)),
  -- Do not enable a second writer before all readers and writers support cutover.
  constraint primary_only check (owner_id = 'primary')
);
alter table mori_private.contact_placement enable row level security;
revoke all on mori_private.contact_placement from public, anon, authenticated;
insert into mori_private.contact_placement (bucket)
select generate_series(0,4095) on conflict do nothing;

-- One row per contact. Aggregate each child independently to avoid multiplying
-- orders by conversations. The loader never needs email, phone or message text.
create or replace view mori_private.contact_load as
with children as (
  select tenant_id,contact_id,count(*) as messages,0 as orders,0 as touchpoints
    from public.mori_messages group by tenant_id,contact_id
  union all
  select tenant_id,contact_id,0,count(*),0
    from public.mori_orders group by tenant_id,contact_id
  union all
  select tenant_id,contact_id,0,0,count(*)
    from public.mori_touchpoints group by tenant_id,contact_id
)
select c.tenant_id,c.id as contact_id,mori_private.contact_bucket_v1(c.tenant_id,c.id) as bucket,
       coalesce(sum(ch.messages),0)::bigint as messages,
       coalesce(sum(ch.orders),0)::bigint as orders,
       coalesce(sum(ch.touchpoints),0)::bigint as touchpoints
from public.mori_contacts c left join children ch
  on ch.tenant_id=c.tenant_id and ch.contact_id=c.id
group by c.tenant_id,c.id;
revoke all on mori_private.contact_load from public, anon, authenticated;
