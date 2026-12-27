import { configurePage, studioSchema } from "@/lib/bot-studio";
import type { Tenant } from "@/lib/types";
import { currentPool } from "./db";
import { botSubscriptionActive } from "./subscriptions";

// Missing Page ownership, missing live versions and invalid configuration
// must never fall back to another Page or to the old tenant-wide settings.
export async function pageBot(tenant: Tenant, pageId: string | null) {
  if (!pageId) return configurePage(tenant, null, false);
  const { rows: [row] } = await currentPool().query(
    `select b.live,b.enabled from mori_private.page_bots b
       join mori_resources r on r.tenant_id=b.tenant_id and r.id=b.page_id
      where b.tenant_id=$1 and b.page_id=$2 and r.type='page' and r.status='connected'`,
    [tenant.id, pageId],
  );
  const parsed = studioSchema.safeParse(row?.live);
  if (!parsed.success) return configurePage(tenant, null, false);
  return configurePage(tenant, parsed.data,
    row.enabled && await botSubscriptionActive(tenant.id).catch(() => false));
}
