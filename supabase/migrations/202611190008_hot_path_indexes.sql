-- Hot-path indexes for read patterns the snapshot, worker, and RLS use often.
-- Created concurrently-safe (plain) since tables are small today; revisit if they grow.

-- Snapshot sorts
create index if not exists mori_orders_tenant_created on public.mori_orders (tenant_id, created_at desc);
create index if not exists mori_messages_tenant_sent on public.mori_messages (tenant_id, sent_at);
create index if not exists mori_touchpoints_tenant_status on public.mori_touchpoints (tenant_id, status, scheduled_at);
create index if not exists mori_audit_tenant_created on public.mori_audit (tenant_id, created_at desc);
create index if not exists mori_audit_tenant_action on public.mori_audit (tenant_id, action, created_at desc);
create index if not exists mori_documents_tenant_created on public.mori_documents (tenant_id, created_at desc);
create index if not exists mori_faqs_tenant_active on public.mori_faqs (tenant_id, active, question);

-- RLS and attribution lookups
create index if not exists mori_contacts_tenant_page on public.mori_contacts (tenant_id, page_id);
create index if not exists mori_contacts_tenant_source_ad on public.mori_contacts (tenant_id, source_ad_id);
create index if not exists mori_assignments_user on public.mori_assignments (tenant_id, user_id, resource_id);

-- Worker polls and conversion triggers
create index if not exists mori_webhook_events_status on public.mori_webhook_events (status, created_at);
create index if not exists mori_orders_tenant_contact_paid on public.mori_orders (tenant_id, contact_id) where status = 'paid';
create index if not exists mori_messages_sending on public.mori_messages (sent_at) where direction = 'outbound' and status = 'sending';
create index if not exists mori_ads_tenant_automation on public.mori_ads (tenant_id, status) where automation_enabled = true;
