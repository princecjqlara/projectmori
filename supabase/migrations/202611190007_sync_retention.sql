-- Keep the sync log bounded as users and sync frequency grow.
-- 1. Unchanged rows must not produce change entries: the hourly ad sync upserts
--    ~90 days of spend per tenant, and most of it is identical to the last run.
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

  -- No-op updates (same values, fresh updated_at) are not client-relevant changes.
  if TG_OP = 'UPDATE' and
     to_jsonb(old) - 'updated_at' = to_jsonb(new) - 'updated_at' then
    return new;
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

-- 2. The replay index duplicates the primary key prefix; drop it.
drop index if exists public.mori_sync_changes_replay;

-- 3. Idempotency rows must expire, or every queued edit is stored forever.
--    The writer sets a 7-day window; a sweep job deletes what ages past it.
alter table public.mori_sync_idempotency
  alter column expires_at set default now() + interval '7 days';
