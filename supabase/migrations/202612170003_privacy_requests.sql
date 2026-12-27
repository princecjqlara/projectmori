-- The service operator handles privacy requests independently of workspace access.
create table mori_private.privacy_requests (
  reference uuid primary key default gen_random_uuid(),
  submitted_at timestamptz not null default now(),
  sender_hash text not null,
  payload_encrypted text not null
);
revoke all on mori_private.privacy_requests from public, anon, authenticated;
create index privacy_requests_submitted on mori_private.privacy_requests(submitted_at);
create trigger mori_guard_growth before insert or update on mori_private.privacy_requests
  for each statement execute function mori_private.guard_growth();
