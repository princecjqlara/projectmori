import { z } from "zod";
import { findEmployee } from "./agency-access";
import { HttpError, getUser } from "./auth";
import { pool } from "./db";
import { workspaceShard } from "./workspace-shards";

// Facebook authorizations belong to agency employees. Client logins and legacy
// workspace roles alone can never grant the authority to acquire credentials.
export async function requireFacebookEmployee(userId: string, tenantId: string | null, expectedOrg?: string) {
  const employee = await findEmployee(userId);
  if (!employee || (expectedOrg && employee.org_id !== expectedOrg))
    throw new HttpError(403, "Only an active employee may connect Facebook.");
  if (tenantId) {
    const client = await pool.query(
      "select 1 from mori_private.clients where org_id=$1 and tenant_id=$2 and archived_at is null",
      [employee.org_id, tenantId],
    );
    if (!client.rowCount) throw new HttpError(403, "This client is unavailable.");
    const shard = await workspaceShard(tenantId);
    const { rows: [member] } = await shard.pool.query(
      `select m.role from mori_memberships m join mori_tenants t on t.id=m.tenant_id
       where m.tenant_id=$1 and m.user_id=$2 and t.archived_at is null`, [tenantId, userId],
    );
    if (!member || member.role !== employee.role || !["head","admin","member"].includes(member.role))
      throw new HttpError(403, "This client is not assigned to you.");
  }
  return employee;
}

export async function facebookActor(request: Request) {
  const { id: userId } = await getUser(request);
  const tenantId = z.uuid().nullable().parse(request.headers.get("x-tenant-id") || null);
  const employee = await requireFacebookEmployee(userId, tenantId);
  return { tenantId, userId, orgId: employee.org_id, role: employee.role };
}
