import type { Contact } from "@/lib/types";
import type { DB } from "./db";
import { contactBucket } from "./contact-shards";

// Keep the caller's connection, role and locks for the entire operation.
// Contacts stay with the workspace. The bucket is only a logical identifier.
export function contactStore(db: DB, tenantId: string, contactId: string) {
  const bucket = contactBucket(tenantId, contactId);
  return {
    bucket,
    async read(lock = false): Promise<Contact | undefined> {
      const { rows } = await db.query<Contact>(
        "select * from mori_contacts where tenant_id=$1 and id=$2" + (lock ? " for update" : ""),
        [tenantId, contactId],
      );
      return rows[0];
    },
  };
}
