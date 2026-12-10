-- Row freshness for conflict-aware offline edits. Server writes always win;
-- the client sends the version it based its edit on and is rejected on mismatch.
alter table public.mori_contacts add column if not exists updated_at timestamptz not null default now();

create or replace function public.mori_touch_updated_at()
returns trigger language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end
$$;

drop trigger if exists mori_contacts_touch on public.mori_contacts;
create trigger mori_contacts_touch
  before update on public.mori_contacts
  for each row execute function public.mori_touch_updated_at();
