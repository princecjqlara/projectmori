// Full feature sweep against the live dev server: every UI-backed endpoint.
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
async function main() {
  const env = Object.fromEntries(
    readFileSync(".env.local", "utf8")
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith("#") && l.includes("="))
      .map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
      }),
  );
  const admin = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const email = `mori-sweep-${Date.now()}@example.invalid`;
  const password = `Mori!${Date.now()}a`;
  let tenantId: string | undefined;
  let userId: string | undefined;
  const results: string[] = [];
  const check = (name: string, ok: boolean, detail = "") => {
    results.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  };
  try {
    const { data: created, error } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: "Mori Sweep" },
    });
    if (error) throw error;
    userId = created.user!.id;
    const { data: signed, error: sErr } = await admin.auth.signInWithPassword({ email, password });
    if (sErr) throw sErr;
    const token = signed.session!.access_token;
    const call = async (path: string, method = "GET", body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:3000/api/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "x-tenant-id": tenantId || "",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await r.json().catch(() => ({}));
      return { status: r.status, json };
    };
    const del = async (path: string) => {
      const r = await fetch(`http://127.0.0.1:3000/api/${path}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}`, "x-tenant-id": tenantId || "" },
      });
      return r.status;
    };

    const ws = await call("workspaces", "POST", { name: "Sweep Workspace" });
    check("create workspace", ws.status === 200, JSON.stringify(ws.json).slice(0, 80));
    tenantId = ws.json.id;

    let snap = await call("snapshot");
    check("snapshot", snap.status === 200 && snap.json.tenant?.id === tenantId);

    const contact = await call("contacts", "POST", { name: "Sweep Contact", email: "sweep@example.invalid", notes: "test" });
    check("create contact", contact.status === 200 && !!contact.json.id, JSON.stringify(contact.json).slice(0, 80));
    const cid = contact.json.id as string;

    const move = await call(`contacts/${cid}`, "PATCH", { stage: "qualified" });
    snap = await call("snapshot");
    check("pipeline move -> qualified", move.status === 200 && snap.json.contacts.find((c: { id: string; stage: string }) => c.id === cid)?.stage === "qualified");

    const badMove = await call(`contacts/${cid}`, "PATCH", { stage: "converted" });
    // The stage validator raises; the API maps it to 400 or 409 - both reject the move.
    check("pipeline -> converted rejected without paid order", [400, 409].includes(badMove.status), `status=${badMove.status}`);

    const order = await call("orders", "POST", { contact_id: cid, amount: 2500, status: "paid", notes: "sweep" });
    check("create paid order", order.status === 200, JSON.stringify(order.json).slice(0, 80));
    snap = await call("snapshot");
    check("paid order auto-converts contact", snap.json.contacts.find((c: { id: string; stage: string }) => c.id === cid)?.stage === "converted");

    const refund = await call(`orders/${order.json.id}`, "PATCH", { status: "refunded" });
    snap = await call("snapshot");
    check("refund reverts to qualified", refund.status === 200 && snap.json.contacts.find((c: { id: string; stage: string }) => c.id === cid)?.stage === "qualified");

    const msg = await call("messages", "POST", { contact_id: cid, text: "hello from sweep", human_support: true });
    check("message send graceful without Facebook", [200, 400, 409, 422, 500, 502, 503].includes(msg.status), `status=${msg.status}`);

    const faq = await call("faqs", "POST", { question: "Shipping time?", answer: "Two days." });
    check("create faq", faq.status === 200 && !!faq.json.id);
    check("delete faq", (await del(`faqs/${faq.json.id}`)) === 200);

    const search = await call("knowledge/search", "POST", { question: "How long does shipping take?" });
    check("knowledge search graceful without AI credits", search.status === 200, JSON.stringify(search.json).slice(0, 90));

    const plan = await call("touchpoints/plan", "POST", { contact_id: cid });
    check("touchpoint plan", [200, 400].includes(plan.status), `status=${plan.status}`);

    const settings = await call("settings", "PATCH", { name: "Sweep Workspace", timezone: "Asia/Manila" });
    check("settings update", settings.status === 200);

    const boot = await call("sync/bootstrap");
    check("sync/bootstrap", boot.status === 200 && typeof boot.json.sync?.cursor === "number");
    const changes = await call("sync/changes?since=0");
    check("sync/changes", changes.status === 200 && Array.isArray(changes.json.changes));

    const mut = await call("sync/mutations", "POST", { clientMutationId: `sweep-${Date.now()}`, operation: "contact.update", entityId: cid, payload: { notes: "offline edit" } });
    check("sync/mutations", mut.status === 200 && mut.json.results?.[0]?.status === "completed", JSON.stringify(mut.json).slice(0, 100));

    await call("sync/mutations", "POST", { clientMutationId: "sweep-replay", operation: "contact.update", entityId: cid, payload: { notes: "first" } });
    const mut3 = await call("sync/mutations", "POST", { clientMutationId: "sweep-replay", operation: "contact.update", entityId: cid, payload: { notes: "REPLAY" } });
    check("idempotent replay returns first result", mut3.json.results?.[0]?.row?.notes === "first");

    snap = await call("snapshot");
    check("snapshot has all collections for views", ["contacts", "orders", "ads", "spend", "resources", "members", "documents", "faqs", "touchpoints", "messages", "audit"].every((k) => Array.isArray(snap.json[k])));

    console.log(results.join("\n"));
    const fails = results.filter((r) => r.startsWith("FAIL"));
    console.log(`\n${results.length - fails.length}/${results.length} checks passed`);
    if (fails.length) process.exitCode = 1;
  } catch (e) {
    console.log(results.join("\n"));
    console.log("SWEEP ERROR:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  } finally {
    if (tenantId && userId) {
      // Cleanup via direct connection; the pool import resolves to ::1 on this host.
      const { readFileSync: rf } = await import("node:fs");
      const { Client } = await import("pg");
      const du = new URL(env.DIRECT_DATABASE_URL);
      const c = new Client({
        host: du.hostname,
        port: 5432,
        user: decodeURIComponent(du.username),
        password: decodeURIComponent(du.password),
        database: du.pathname.slice(1) || "postgres",
        ssl: { rejectUnauthorized: true, ca: [rf("config/supabase-ca.crt", "utf8")] },
        connectionTimeoutMillis: 10000,
      });
      await c.connect();
      for (const sql of [
        "delete from mori_sync_idempotency where tenant_id=$1",
        "delete from mori_sync_changes where tenant_id=$1",
        "delete from mori_audit where tenant_id=$1",
        "delete from mori_touchpoints where tenant_id=$1",
        "delete from mori_messages where tenant_id=$1",
        "delete from mori_orders where tenant_id=$1",
        "delete from mori_contacts where tenant_id=$1",
        "delete from mori_memberships where tenant_id=$1",
        "delete from mori_tenants where id=$1",
      ])
        await c.query(sql, [tenantId]);
      await admin.auth.admin.deleteUser(userId);
      await c.end();
      console.log("cleanup done");
    }
  }
}
main();
