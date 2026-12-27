-- The login identifies a person. Only a local membership grants tenant access.
alter table public.mori_tenants add column archived_at timestamptz;
alter table public.mori_memberships drop constraint mori_memberships_role_check,
  add constraint mori_memberships_role_check check (role in ('head','admin','member','client'));

create or replace function public.mori_role(t uuid) returns text
language sql stable security definer set search_path=pg_catalog as $$
  select m.role from public.mori_memberships m join public.mori_tenants w on w.id=m.tenant_id
  where m.tenant_id=t and m.user_id=auth.uid() and w.archived_at is null
$$;
-- No implicit access for team leaders, including those who originally connected a Page.
create or replace function public.mori_access(t uuid,r text) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
  select coalesce(public.mori_role(t)='head' or
    (public.mori_role(t) in ('admin','member') and exists(
       select 1 from public.mori_assignments a where a.tenant_id=t and a.user_id=auth.uid() and a.resource_id=r
    )),false)
$$;
alter policy resources_read on public.mori_resources using
  (public.mori_access(tenant_id,id) or (type='page' and public.mori_role(tenant_id)='client'));
alter policy membership_read on public.mori_memberships using
  (public.mori_role(tenant_id) in ('head','admin','member') or
    (public.mori_role(tenant_id)='client' and user_id=auth.uid()));
alter policy assignments_read on public.mori_assignments using (public.mori_access(tenant_id,resource_id));
alter policy audit_read on public.mori_audit using (public.mori_role(tenant_id)='head');
alter policy audit_insert on public.mori_audit with check
  (public.mori_role(tenant_id) in ('head','admin','member') and actor_id=auth.uid());
alter policy ads_update on public.mori_ads using
  (public.mori_role(tenant_id) in ('head','admin') and public.mori_access(tenant_id,account_id))
  with check (public.mori_role(tenant_id) in ('head','admin') and public.mori_access(tenant_id,account_id));
alter policy document_read on public.mori_documents using (public.mori_role(tenant_id) in ('head','admin','member'));
alter policy chunk_read on public.mori_chunks using (public.mori_role(tenant_id) in ('head','admin','member'));
alter policy faq_read on public.mori_faqs using (public.mori_role(tenant_id) in ('head','admin','member'));
revoke update (bot_enabled) on public.mori_tenants from authenticated;

alter table public.mori_contacts
  add column messenger_name text,
  add column profile_pic text,
  add column profile_checked_at timestamptz,
  add column address text,
  add column birthday date,
  add column tags jsonb not null default '[]',
  add column interests text,
  add column custom_fields jsonb not null default '{}';
grant update (address,birthday,tags,interests,custom_fields) on public.mori_contacts to authenticated;

-- Shared contacts are bookmarks within existing Page permissions. They never grant Page access.
create table public.mori_contact_shares (
  tenant_id uuid not null,
  contact_id uuid not null,
  user_id uuid not null,
  shared_by uuid not null,
  shared_at timestamptz not null default now(),
  primary key (tenant_id,contact_id,user_id),
  foreign key (tenant_id,contact_id) references public.mori_contacts(tenant_id,id) on delete cascade,
  foreign key (tenant_id,user_id) references public.mori_memberships(tenant_id,user_id) on delete cascade
);
alter table public.mori_contact_shares enable row level security;
revoke all on public.mori_contact_shares from public,anon,authenticated;
grant select,insert,delete on public.mori_contact_shares to authenticated;
create policy shares_visible on public.mori_contact_shares for select to authenticated
  using (public.mori_contact_access(tenant_id,contact_id));
create policy shares_create on public.mori_contact_shares for insert to authenticated with check
  (shared_by=auth.uid() and exists (
    select 1 from public.mori_contacts c
    join public.mori_memberships m on m.tenant_id=c.tenant_id
    where c.id=mori_contact_shares.contact_id and c.tenant_id=mori_contact_shares.tenant_id
      and m.user_id=mori_contact_shares.user_id and
       (m.role='head' or (m.role in ('admin','member') and exists
         (select 1 from public.mori_assignments a where a.tenant_id=c.tenant_id and a.resource_id=c.page_id and a.user_id=m.user_id)))));
create policy shares_remove on public.mori_contact_shares for delete to authenticated using
  (public.mori_contact_access(tenant_id,contact_id) and
   (user_id=auth.uid() or shared_by=auth.uid() or public.mori_role(tenant_id)='head'));
create trigger mori_guard_growth before insert or update on public.mori_contact_shares
  for each statement execute function mori_private.guard_growth();

-- Remove stale contact handoffs when a Page is revoked, even if it is granted again later.
create function mori_private.clear_handoffs() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
begin
  delete from public.mori_contact_shares s using public.mori_contacts c
    where s.tenant_id=old.tenant_id and s.user_id=old.user_id and c.tenant_id=s.tenant_id
      and c.id=s.contact_id and c.page_id=old.resource_id;
  update public.mori_contacts set assigned_to=null
    where tenant_id=old.tenant_id and page_id=old.resource_id and assigned_to=old.user_id;
  return old;
end $$;
revoke all on function mori_private.clear_handoffs() from public, anon, authenticated;
create trigger mori_remove_handoffs after delete on public.mori_assignments
  for each row execute function mori_private.clear_handoffs();
