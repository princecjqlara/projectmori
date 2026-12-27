-- Agency records are accessed with the server connection only. The tenant-local
-- onboarding draft stays on the same shard as its bot and messaging data.
create table mori_private.onboarding (
  tenant_id uuid primary key references public.mori_tenants(id),
  details jsonb not null,
  submitted_at timestamptz,
  updated_at timestamptz not null default now(),
  revision integer not null default 1
);
create table mori_private.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);
create table mori_private.employees (
  user_id uuid primary key,
  org_id uuid not null references mori_private.organizations(id),
  role text not null check (role in ('head','admin','member')),
  name text not null,
  email text not null,
  leader_id uuid,
  created_at timestamptz not null default now(),
  unique(org_id,user_id),
  foreign key (org_id,leader_id) references mori_private.employees(org_id,user_id)
);
create table mori_private.clients (
  tenant_id uuid primary key,
  org_id uuid not null references mori_private.organizations(id),
  name text not null,
  created_by uuid not null,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  phase text not null default 'New lead',
  representative text,
  email text,
  phone text,
  foreign key (org_id,created_by) references mori_private.employees(org_id,user_id)
);
create index mori_clients_by_org on mori_private.clients(org_id,created_at desc);
create table mori_private.subscriptions (
  tenant_id uuid primary key references mori_private.clients(tenant_id),
  plan text not null,
  currency text not null,
  amount_minor bigint not null check (amount_minor >= 0),
  allowance bigint check (allowance > 0),
  state text not null check (state in ('trial','active','paused','cancelled','pending')),
  started_at timestamptz not null,
  period_start timestamptz not null,
  period_end timestamptz not null,
  grace_days int not null default 0 check (grace_days between 0 and 31),
  check (started_at <= period_start and period_start < period_end)
);
create table mori_private.subscription_payments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references mori_private.subscriptions(tenant_id),
  period_start timestamptz not null,
  reference text not null,
  amount_minor bigint not null check(amount_minor > 0),
  currency text not null,
  actor_id uuid not null,
  paid_at timestamptz not null default now(),
  unique(tenant_id,reference)
);
create table mori_private.agency_activity (
  id bigint generated always as identity primary key,
  org_id uuid not null references mori_private.organizations(id),
  actor_id uuid not null,
  tenant_id uuid,
  action text not null,
  created_at timestamptz not null default now()
);
do $$
declare relation text;
begin
  foreach relation in array array['organizations','employees','clients','subscriptions',
      'subscription_payments','onboarding','agency_activity']
  loop
    execute format('revoke all on mori_private.%I from public,anon,authenticated',relation);
    execute format('create trigger mori_guard_growth before insert or update on mori_private.%I
      for each statement execute function mori_private.guard_growth()',relation);
  end loop;
end $$;
