import { pool } from "./db";

// Existing installations have no plan until explicitly enrolled. New clients
// receive a pending plan during provisioning. A plan can expire without a cron.
export async function botSubscriptionActive(tenantId: string): Promise<boolean> {
  const { rows } = await pool.query<{active:boolean}>(`
    select c.archived_at is null and (
      s.tenant_id is null or (
        s.state in ('active','trial') and s.period_start <= now()
        and now() < s.period_end + s.grace_days * interval '24 hours'
      )
    ) as active
    from mori_private.clients c left join mori_private.subscriptions s using(tenant_id)
    where c.tenant_id=$1`, [tenantId]);
  return rows[0]?.active ?? true;
}
