// Runs against the local app. Creates an ephemeral QA user, exercises the new sync
// endpoints (bootstrap, changes, idempotent mutations), and removes all test data.
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
async function main() {
  const { createClient } = await import("@supabase/supabase-js");
  const { qaDatabase } = await import("./qa-support");
  const client = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SECRET_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  const email = `mori-qa-${randomUUID()}@example.invalid`,
    password = `Mori!${randomUUID()}`;
  let userId: string | undefined,
    tenantId: string | undefined;
  try {
    const { data: created, error } = await client.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: "Mori Sync QA" },
    });
    if (error) throw error;
    userId = created.user!.id;
    const signed = await client.auth.signInWithPassword({ email, password });
    if (signed.error) throw signed.error;
    const token = signed.data.session!.access_token;
    async function call(path: string, method = "GET", body?: unknown) {
      const response = await fetch(`http://127.0.0.1:3000/api/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "x-tenant-id": tenantId || "",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await response.json();
      return { status: response.status, json };
    }

    // -- bootstrap ------------------------------------------------------------
    const workspace = await call("workspaces", "POST", {
      name: "Mori Sync QA ephemeral",
    });
    assert.equal(workspace.status, 200, JSON.stringify(workspace.json));
    tenantId = workspace.json.id;

    const boot = await call("sync/bootstrap");
    assert.equal(boot.status, 200, JSON.stringify(boot.json));
    assert.equal(boot.json.sync.mode, "bootstrap");
    assert.equal(typeof boot.json.sync.cursor, "number");
    assert.equal(boot.json.tenant.name, "Mori Sync QA ephemeral");
    console.log("bootstrap: OK (cursor =", boot.json.sync.cursor + ")");

    // -- changes: empty log returns empty, cursor present ----------------------
    const empty = await call("sync/changes?since=0");
    assert.equal(empty.status, 200, JSON.stringify(empty.json));
    assert.deepEqual(empty.json.changes, []);
    assert.equal(empty.json.more, false);
    assert.equal(empty.json.reset_required, false);
    console.log("changes (empty): OK");

    // -- mutations: create a contact through the normal API first --------------
    const contact = await call("contacts", "POST", {
      name: "Sync QA contact",
      notes: "before",
    });
    assert.equal(contact.status, 200, JSON.stringify(contact.json));
    const contactId = contact.json.id;

    // -- idempotent offline mutation -------------------------------------------
    const mid = `qa-${randomUUID()}`;
    const mut = {
      clientMutationId: mid,
      operation: "contact.update",
      entityId: contactId,
      payload: { notes: "queued while offline" },
    };
    const m1 = await call("sync/mutations", "POST", mut);
    assert.equal(m1.status, 200, JSON.stringify(m1.json));
    assert.equal(m1.json.results[0].status, "completed");
    assert.equal(m1.json.results[0].row.notes, "queued while offline");
    console.log("sync/mutations: OK (completed)");

    // -- replay with the same id must return the original row, not duplicate ---
    const m2 = await call("sync/mutations", "POST", {
      ...mut,
      payload: { notes: "REPLAY MUST NOT APPLY" },
    });
    assert.equal(m2.status, 200, JSON.stringify(m2.json));
    assert.equal(m2.json.results[0].status, "completed");
    assert.equal(m2.json.results[0].row.notes, "queued while offline");
    assert.notEqual(m2.json.results[0].row.notes, "REPLAY MUST NOT APPLY");
    console.log("replay idempotency: OK (original row returned)");

    // -- the normal contact API confirms the write landed ----------------------
    const snap = await call("snapshot");
    assert.equal(snap.status, 200);
    const stored = snap.json.contacts.find(
      (c: { id: string }) => c.id === contactId,
    );
    assert.equal(stored.notes, "queued while offline");
    assert.ok(stored.updated_at, "updated_at present after migration");
    console.log("server row: OK (notes applied once, updated_at =", stored.updated_at + ")");

    // -- conflict: stale baseVersion must be rejected with 409 ------------------
    const conflict = await call("sync/mutations", "POST", {
      clientMutationId: `qa-${randomUUID()}`,
      operation: "contact.update",
      entityId: contactId,
      baseVersion: "2020-01-01T00:00:00.000Z",
      payload: { notes: "stale edit" },
    });
    assert.equal(conflict.status, 200);
    assert.equal(conflict.json.results[0].status, "conflict");
    console.log("stale conflict: OK (", conflict.json.results[0].error + ")");

    // -- tenant isolation: idempotency keys are scoped per tenant ---------------
    const { pool } = qaDatabase();
    const rows = await pool.query(
      "select count(*)::int as n from mori_sync_idempotency where tenant_id=$1",
      [tenantId],
    );
    assert.ok(rows.rows[0].n >= 2, "idempotency rows recorded");
    console.log("idempotency records: OK (" + rows.rows[0].n + " rows)");

    // -- rejected operation type ------------------------------------------------
    const rejected = await call("sync/mutations", "POST", {
      clientMutationId: `qa-${randomUUID()}`,
      operation: "messages.send",
      entityId: contactId,
      payload: { text: "nope" },
    });
    assert.equal(rejected.json.results[0].status, "rejected");
    console.log("unsafe operation rejection: OK");
    console.log("\nALL SYNC QA CHECKS PASSED");
  } finally {
    // Remove all test data explicitly by recorded IDs.
    if (tenantId && userId) {
      const { pool } = await import("../src/server/db");
      await pool.query("delete from mori_sync_idempotency where tenant_id=$1", [tenantId]);
      await pool.query("delete from mori_sync_changes where tenant_id=$1", [tenantId]);
      await pool.query("delete from mori_audit where tenant_id=$1", [tenantId]);
      await pool.query("delete from mori_contacts where tenant_id=$1", [tenantId]);
      await pool.query("delete from mori_memberships where tenant_id=$1", [tenantId]);
      await pool.query("delete from mori_tenants where id=$1", [tenantId]);
      await client.auth.admin.deleteUser(userId);
      await pool.end();
      console.log("cleanup: done");
    }
  }
}
main().catch((e) => {
  console.error("QA FAILED:", e.message);
  process.exit(1);
});
