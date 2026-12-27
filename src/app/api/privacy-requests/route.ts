import { z } from "zod";
import { requestTopics } from "@/lib/privacy";
import { encrypt, sign } from "@/server/crypto";
import { transaction } from "@/server/db";

const schema = z.strictObject({
  email: z.string().trim().max(254).pipe(z.email()),
  topic: z.enum(requestTopics),
  details: z.string().trim().min(1).max(1200),
});
const headers = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
  const reject = (status: number) => Response.json({ received: false }, { status, headers });
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return reject(403);
  if (Number(request.headers.get("content-length")) > 8192) return reject(413);
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return reject(415);
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 8192) return reject(413);
  let input;
  try { input = schema.safeParse(JSON.parse(raw)); }
  catch { return reject(400); }
  if (!input.success) return reject(400);
  try {
    const payload = encrypt(JSON.stringify(input.data));
    const sender = request.headers.get("x-real-ip") || input.data.email.toLowerCase();
    const hash = sign("privacy-request:" + sender, process.env.TOKEN_ENCRYPTION_KEY!);
    const reference = await transaction(async db => {
      await db.query("select pg_advisory_xact_lock(hashtext('mori_privacy_requests'))");
      const { rows: [limit] } = await db.query(
        `select count(*) >= 100 or count(*) filter (where sender_hash=$1) >= 5 as exceeded
           from mori_private.privacy_requests where submitted_at > now() - interval '1 hour'`, [hash],
      );
      if (limit.exceeded) return null;
      const { rows: [row] } = await db.query(
        "insert into mori_private.privacy_requests(sender_hash,payload_encrypted) values ($1,$2) returning reference",
        [hash, payload],
      );
      return row.reference;
    });
    if (!reference) return reject(429);
    return Response.json({ reference }, { status: 201, headers });
  } catch {
    // Never include form contents or database error details in the response or logs.
    return reject(503);
  }
}
