import { profileFields } from "@/lib/contact-details";
import { currentPool } from "./db";
import { decrypt } from "./crypto";
import { graph } from "./facebook";

// Claim before fetching, so duplicate events never start a burst of profile lookups.
// No profile access or an expired token must never prevent processing the inbound message.
export async function syncContactProfile(tenantId: string, contactId: string) {
  const db = currentPool();
  const { rows: [row] } = await db.query(
    `update mori_contacts c set profile_checked_at=now()
       from mori_resources r, mori_tenants t
      where c.tenant_id=$1 and c.id=$2 and t.id=c.tenant_id and t.archived_at is null
        and c.source='messenger' and c.external_id ~ '^[0-9]+$' and not c.opted_out
        and c.last_inbound_at is not null and r.tenant_id=c.tenant_id and r.id=c.page_id
        and r.type='page' and r.status='connected'
        and (c.profile_checked_at is null or c.profile_checked_at < now()-interval '24 hours')
      returning c.external_id,c.page_id,r.token_encrypted`, [tenantId,contactId]);
  if (!row) return false;
  const result = await graph(row.external_id,decrypt(row.token_encrypted), {
    fields:"name,first_name,last_name,profile_pic",
  });
  const profile = profileFields(result);
  if (!profile) return false;
  const updated = await db.query(
    `update mori_contacts set messenger_name=coalesce($5,messenger_name),profile_pic=$6
      where tenant_id=$1 and id=$2 and page_id=$3 and external_id=$4 and not opted_out`,
    [tenantId,contactId,row.page_id,row.external_id,profile.name,profile.pic]);
  return !!updated.rowCount && !!profile.name;
}
