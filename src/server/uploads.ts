import { randomUUID } from "node:crypto";
import { z } from "zod";
import { uploadBucket, uploadLimits } from "@/lib/uploads";
import { adminSupabase, HttpError, type Context } from "./auth";
import { pool } from "./db";

// A browser can close after uploading bytes but before handing off the file.
// Only the primary Supabase project hosts staging storage, including for shards.
export async function removeAbandonedUploads() {
  if (!(await pool.query("select to_regclass('storage.objects') as objects")).rows[0].objects) return;
  const { rows } = await pool.query<{ name: string }>(
    `select name from storage.objects where bucket_id=$1 and created_at<now()-interval '1 day'
       and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/(media|knowledge)/[0-9a-f-]{36}$'
     order by created_at limit 100`, [uploadBucket],
  );
  if (!rows.length) return;
  const { error } = await adminSupabase().storage.from(uploadBucket).remove(rows.map(row => row.name));
  if (error) throw new HttpError(503, "Temporary storage cleanup failed.");
}

type Kind = keyof typeof uploadLimits;
const metadata = z.object({
  name: z.string().trim().min(1).max(250),
  type: z.string().max(150),
  size: z.int().positive(),
});
function check(ctx: Context, kind: Kind, size: number) {
  if (kind === "knowledge" && ctx.role === "member")
    throw new HttpError(403, "Only administrators can upload knowledge.");
  if (size > uploadLimits[kind]) throw new HttpError(413, "Upload too large.");
}
function objectPath(ctx: Context, kind: Kind, id: string) {
  return `${ctx.tenant.id}/${ctx.userId}/${kind}/${id}`;
}

export async function prepareUpload(ctx: Context, request: Request) {
  const { kind, size } = metadata.extend({ kind: z.enum(["knowledge", "media"]) }).parse(await request.json());
  check(ctx, kind, size);
  const id = randomUUID();
  const path = objectPath(ctx, kind, id);
  const { data, error } = await adminSupabase().storage.from(uploadBucket).createSignedUploadUrl(path);
  if (error) throw new HttpError(503, "Large file storage is unavailable. Try a file under 4 MB.");
  return { id, path, token: data.token };
}

export async function readUpload(ctx: Context, request: Request, kind: Kind) {
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    const file = (await request.formData()).get("file");
    if (!(file instanceof File)) throw new HttpError(400, "Choose a file.");
    check(ctx, kind, file.size);
    return file;
  }
  const body = metadata.extend({ id: z.uuid() }).parse(await request.json());
  check(ctx, kind, body.size);
  // Rebuild the entire path from the authenticated workspace and user.
  const path = objectPath(ctx, kind, body.id);
  const bucket = adminSupabase().storage.from(uploadBucket);
  const { data, error } = await bucket.download(path);
  if (error) throw new HttpError(400, "Upload expired or incomplete. Select the file again.");
  const removed = await bucket.remove([path]);
  if (removed.error) console.warn("Temporary upload cleanup failed.");
  if (data.size !== body.size) throw new HttpError(400, "Uploaded file size changed.");
  return new File([data], body.name, { type: body.type });
}
