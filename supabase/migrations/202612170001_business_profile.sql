-- Keep the profile and price list on the workspace's existing shard.
-- The tenant read and admin-only update policies also apply to this column.
alter table public.mori_tenants add column business_profile jsonb
  check (jsonb_typeof(business_profile) = 'object');
grant update (business_profile) on public.mori_tenants to authenticated;
