-- Offline migration. All four relations use the same UUID hash function and modulus.
-- The public parents retain their names, grants, RLS, validation and consistency triggers.
-- No CASCADE here. An unexpected external dependency must roll the migration back.
set local lock_timeout='5s';
lock table public.mori_contacts,public.mori_messages,public.mori_orders,
  public.mori_touchpoints,public.mori_contact_shares in access exclusive mode;

-- PostgreSQL requires the partition key in local unique indexes. Keep global
-- Messenger identity, delivery dedupe and reverse ID lookup in small registries.
create table mori_private.contact_identities (
  id uuid primary key, tenant_id uuid not null, page_id text, external_id text,
  unique(tenant_id,page_id,external_id)
);
create table mori_private.contact_children (
  kind text not null, id uuid not null, tenant_id uuid not null, contact_id uuid not null,
  external_id text, primary key(kind,id), unique(kind,tenant_id,external_id)
);
revoke all on mori_private.contact_identities,mori_private.contact_children from public,anon,authenticated;

create function mori_private.register_contact() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='UPDATE' and (new.id<>old.id or new.tenant_id<>old.tenant_id) then
    raise exception 'Cannot reassign record identity';
  end if;
  if tg_argv[0]='contacts' then
    if tg_op='DELETE' then
      delete from mori_private.contact_identities where id=old.id;
    elsif tg_op='INSERT' then
      insert into mori_private.contact_identities values(new.id,new.tenant_id,new.page_id,new.external_id);
    elsif (old.page_id,old.external_id) is distinct from (new.page_id,new.external_id) then
      update mori_private.contact_identities set page_id=new.page_id,external_id=new.external_id where id=new.id;
    end if;
  else
    if tg_op='DELETE' then
      delete from mori_private.contact_children where kind=tg_argv[0] and id=old.id;
    elsif tg_op='INSERT' then
      insert into mori_private.contact_children values(tg_argv[0],new.id,new.tenant_id,new.contact_id,to_jsonb(new)->>'external_id');
    elsif new.contact_id<>old.contact_id then
      raise exception 'Cannot change record owner';
    elsif tg_argv[0]='messages' then
      update mori_private.contact_children set external_id=new.external_id where kind='messages' and id=new.id;
    end if;
  end if;
  return null;
end $$;
revoke all on function mori_private.register_contact() from public,anon,authenticated;

do $$
declare
  names text[]:=array['mori_contacts','mori_messages','mori_orders','mori_touchpoints'];
  tbl text; part text; col text; ddl text; k int; n bigint; m bigint;
  definitions text[]:='{}'; oldview text; shares text;
begin
  select pg_get_viewdef('mori_private.contact_load'::regclass) into oldview;
  drop view mori_private.contact_load;
  select with_check into strict shares from pg_policies where schemaname='public' and tablename='mori_contact_shares' and policyname='shares_create';
  alter policy shares_create on public.mori_contact_shares with check(false);
  alter table public.mori_contact_shares drop constraint mori_contact_shares_tenant_id_contact_id_fkey;
  -- Capture definitions while they still reference the canonical relation names.
  for ddl in
    select pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid=t.tgrelid
      where c.relnamespace='public'::regnamespace and c.relname=any(names) and not t.tgisinternal
    union all
    select format('alter table public.%I add constraint %I %s',c.relname,f.conname,pg_get_constraintdef(f.oid))
      from pg_constraint f join pg_class c on c.oid=f.conrelid
      where c.relnamespace='public'::regnamespace and c.relname=any(names) and f.contype='f'
    union all
    select format('create policy %I on public.%I as %s for %s to %s%s%s',policyname,tablename,permissive,cmd,
      (select string_agg(quote_ident(r),',') from unnest(roles) r),
      coalesce(' using ('||qual||')',''),coalesce(' with check ('||with_check||')',''))
      from pg_policies where schemaname='public' and tablename=any(names)
    union all
    select indexdef from pg_indexes i where i.schemaname='public' and i.tablename=any(names)
      and indexdef like 'CREATE INDEX %'
  loop definitions:=array_append(definitions,ddl); end loop;
  foreach tbl in array names loop
    col:=case when tbl='mori_contacts' then 'id' else 'contact_id' end;
    execute format('alter table public.%I rename to %I',tbl,tbl||'_legacy');
    execute format('create table public.%I (like public.%I including defaults including constraints including storage) partition by hash(%I)',tbl,tbl||'_legacy',col);
    execute format('alter table public.%I enable row level security',tbl);
    execute format('revoke all on public.%I from public,anon,authenticated',tbl);
    for k in 0..7 loop
      part:=tbl||'_p'||k;
      execute format('create table mori_private.%I partition of public.%I for values with (modulus 8,remainder %s)',part,tbl,k);
      execute format('revoke all on mori_private.%I from public,anon,authenticated',part);
    end loop;
    execute format('insert into public.%I select * from public.%I',tbl,tbl||'_legacy');
    get diagnostics n=row_count;
    execute format('select count(*) from public.%I',tbl||'_legacy') into m;
    if n<>m then raise exception 'Contact partition row count mismatch'; end if;
  end loop;
  drop table public.mori_orders_legacy,public.mori_messages_legacy,public.mori_touchpoints_legacy;
  drop table public.mori_contacts_legacy;
  alter table public.mori_contacts add primary key(id),add unique(tenant_id,id);
  alter table public.mori_messages add primary key(contact_id,id),add unique(tenant_id,contact_id,external_id);
  alter table public.mori_orders add primary key(contact_id,id);
  alter table public.mori_touchpoints add primary key(contact_id,id),add unique(tenant_id,contact_id,day_number);
  create index mori_contact_identity_lookup on public.mori_contacts(tenant_id,page_id,external_id);
  create index mori_order_id_lookup on public.mori_orders(tenant_id,id);
  create index mori_message_id_lookup on public.mori_messages(tenant_id,id);
  create index mori_touchpoint_id_lookup on public.mori_touchpoints(id);
  foreach ddl in array definitions loop execute ddl; end loop;
  alter table public.mori_contact_shares add foreign key(tenant_id,contact_id) references public.mori_contacts(tenant_id,id) on delete cascade;
  execute 'alter policy shares_create on public.mori_contact_shares with check ('||shares||')';
  execute 'create view mori_private.contact_load as '||oldview;
  revoke all on mori_private.contact_load from public,anon,authenticated;
  insert into mori_private.contact_identities select id,tenant_id,page_id,external_id from public.mori_contacts;
  foreach tbl in array names loop
    if tbl<>'mori_contacts' then
      execute format('insert into mori_private.contact_children select %L,id,tenant_id,contact_id,%s from public.%I',
        substr(tbl,6),case when tbl='mori_messages' then 'external_id' else 'null' end,tbl);
    end if;
    execute format('create trigger mori_identity after insert or update or delete on public.%I for each row execute function mori_private.register_contact(%L)',tbl,substr(tbl,6));
    execute format('analyze public.%I',tbl);
  end loop;
end $$;
grant select on public.mori_contacts,public.mori_messages to authenticated;
grant insert (tenant_id,name,email,phone,page_id,notes,assigned_to) on public.mori_contacts to authenticated;
grant update (name,email,phone,stage,bot_state,notes,objections,form_answers,timezone,opted_out,assigned_to,address,birthday,tags,interests,custom_fields) on public.mori_contacts to authenticated;
grant select,insert,update,delete on public.mori_orders to authenticated;
grant select,update on public.mori_touchpoints to authenticated;

-- Build the allowed Page set once per statement. The underlying grant checks
-- still enforce the signed-in user's membership, archive status and Page scope.
create function public.mori_visible_pages()
returns table(tenant uuid, resource text) language sql stable security definer
set search_path=pg_catalog as $$
  select m.tenant_id,a.resource_id from public.mori_memberships m
  join public.mori_tenants t on t.id=m.tenant_id and t.archived_at is null
  join public.mori_assignments a on a.tenant_id=m.tenant_id and a.user_id=m.user_id
  where m.user_id=auth.uid() and m.role in ('member','admin')
$$;
create function public.mori_owned_tenants()
returns setof uuid language sql stable security definer set search_path=pg_catalog as $$
  select m.tenant_id from public.mori_memberships m
  join public.mori_tenants t on t.id=m.tenant_id and t.archived_at is null
  where m.user_id=auth.uid() and m.role='head'
$$;
revoke all on function public.mori_visible_pages(),public.mori_owned_tenants() from public,anon;
grant execute on function public.mori_visible_pages(),public.mori_owned_tenants() to authenticated;
alter policy contact_read on public.mori_contacts using (
  tenant_id in (select public.mori_owned_tenants()) or
  (tenant_id,page_id) in (select * from public.mori_visible_pages())
);
-- Restrict child access by the contact's tenant AND ID. The nested SELECT
-- reads the RLS-filtered parent. Write checks keep the original predicates.
alter policy message_read on public.mori_messages using (
  (tenant_id,contact_id) in (select c.tenant_id,c.id from public.mori_contacts c)
);
alter policy order_all on public.mori_orders using (
  (tenant_id,contact_id) in (select c.tenant_id,c.id from public.mori_contacts c)
);
alter policy touchpoint_read on public.mori_touchpoints using (
  (tenant_id,contact_id) in (select c.tenant_id,c.id from public.mori_contacts c)
);
