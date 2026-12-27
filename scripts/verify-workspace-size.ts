import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { cleanupQa, qaAuth, qaDatabase, qaUser, qaEmployee } from "./qa-support";
import { uploadBucket } from "../src/lib/uploads";

// A one-page PDF with extra whitespace between objects. The transfer exceeds
// the function body limit while extracted text stays within the knowledge cap.
function samplePdf() {
  const page = "BT /F1 12 Tf 48 700 Td (Test delivery policy.) Tj ET";
  let pdf = "%PDF-1.4\n" + " \n".repeat(5 * 512 * 1024);
  const offsets = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${page.length} >>\nstream\n${page}\nendstream`,
  ].map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  const xref = pdf.length;
  pdf += "xref\n0 6\n0000000000 65535 f \n" + offsets.join("");
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new File([pdf], "QA.pdf", { type: "application/pdf" });
}

async function main() {
  const origin = process.argv.includes("--production")
    ? "https://moriworkspace.vercel.app" : "http://127.0.0.1:3000";
  const { pool, shards } = qaDatabase();
  assert.equal(shards.length, 1, "Use a single QA database for this check.");
  const user = await qaUser("Mori transfer QA");
  let tenant = "", temporaryPath = "";
  try {
    await qaEmployee(user);
    const client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
      { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await client.auth.signInWithPassword(user);
    if (error) throw error;
    async function call(path: string, body?: object, tag?: string) {
      const response = await fetch(origin + "/api/" + path, {
        redirect: "error",
        method: path==="settings" ? "PATCH" : body ? "POST" : "GET",
        headers: {
          Authorization: "Bearer " + data.session!.access_token, "x-tenant-id": tenant,
          "Content-Type": "application/json", ...(tag ? { "If-None-Match": tag } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(response.status, tag ? 304 : 200, path + " status " + response.status);
      return response;
    }
    const created = await call("agency", { action:"create", name: "Transfer QA" });
    tenant = (await created.json()).id;
    await call("settings", { business_profile: {
      hours: "Monday only", offerings: [{ name: "Session", pricing: "fixed", price_minor: 50000 }],
    } });
    assert.equal((await pool.query("select 1 from mori_memberships where tenant_id=$1 and user_id=$2 and role='head'",
      [tenant, user.id])).rowCount, 1);
    await pool.query(`insert into mori_contacts(tenant_id,name,notes)
      select $1,'Synthetic '||n,repeat('Q',19000) from generate_series(1,300) n`, [tenant]);
    const response = await call("snapshot");
    const bytes = await response.arrayBuffer();
    assert(bytes.byteLength > 5_000_000);
    const snapshot = JSON.parse(Buffer.from(bytes).toString());
    assert.equal(snapshot.contacts.length, 300);
    assert.equal(snapshot.tenant.business_profile.offerings[0].price_minor, 50000);
    const tag = response.headers.get("etag");
    assert(tag);
    await call("snapshot", undefined, tag);
    console.log("PASS: business pricing, streamed JSON bytes", bytes.byteLength, "and unchanged snapshot HTTP 304.");

    const file = samplePdf();
    const info = { name: file.name, type: file.type, size: file.size, kind: "knowledge" };
    const ticket = await (await call("uploads", info)).json();
    assert.equal(ticket.path, tenant + "/" + user.id + "/knowledge/" + ticket.id);
    temporaryPath = ticket.path;
    const upload = await client.storage.from(uploadBucket).uploadToSignedUrl(ticket.path, ticket.token, file);
    assert(!upload.error, "Private storage upload failed");
    const result = await (await call("knowledge", { ...info, id: ticket.id })).json();
    assert.equal(result.status, "ready");
    assert.equal(result.chunk_count, 1);
    const { data: remaining, error: storageError } = await qaAuth().storage.from(uploadBucket)
      .list(tenant + "/" + user.id + "/knowledge");
    assert(!storageError && remaining?.length === 0);
    temporaryPath = "";
    console.log("PASS: 5 MiB signed upload, indexing and temporary file removal.");
  } finally {
    if (temporaryPath) await qaAuth().storage.from(uploadBucket).remove([temporaryPath]);
    const rows = await pool.query("select tenant_id from mori_memberships where user_id=$1", [user.id]);
    await cleanupQa(rows.rows.map(row => row.tenant_id), [user.id]);
  }
}
main().catch(error => {
  console.error("Transfer QA failed:", error.code === "ERR_ASSERTION" ? error.message : error.code ?? error.name);
  process.exitCode = 1;
});
