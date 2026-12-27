import { api, HttpError } from "./auth";
import { runWorkerJob } from "./worker";
import { z } from "zod";
import { safeEqual, sign } from "./crypto";
import { shards } from "./db";
import { removeAbandonedUploads } from "./uploads";

const jobs = z.enum(["webhooks", "touchpoints", "sync", "recover", "due"]);

async function consumeTicket(request: Request, header: string, secret: string) {
  const url = new URL(request.url);
  if (request.method !== "POST" || url.pathname !== "/api/worker" || url.search !== "?job=due") return false;
  const match = /^MoriDue ([a-z][a-z0-9_-]{0,30})\.([0-9a-f-]{36})\.([0-9a-f]{64})$/.exec(header);
  if (!match) return false;
  const [, label, ticket, mac] = match;
  const shard = shards.find(s => s.id === label);
  if (!shard || !safeEqual(mac, sign(ticket, sign("mori:due:" + label, secret)))) return false;
  const result = await shard.pool.query(
    "delete from mori_private.dispatch_tickets where id=$1 and expires_at>now()", [ticket],
  );
  return result.rowCount === 1 ? label : false;
}

export function dispatchJob(request: Request) {
  return api(async () => {
    const secret = process.env.CRON_SECRET;
    const header = request.headers.get("authorization") ?? "";
    if (!secret || secret.trim().length < 16) throw new HttpError(401,"Scheduler authorization required.");
    const ticket = safeEqual(header, "Bearer " + secret) ? null : await consumeTicket(request, header, secret);
    if (ticket===false)
      throw new HttpError(401, "Scheduler authorization required.");
    const params = new URL(request.url).searchParams;
    if (params.getAll("job").length > 1) throw new HttpError(400, "Specify one job.");
    const job = jobs.parse(params.get("job") ?? "webhooks");
    const result = ticket ? await runWorkerJob(job,ticket) : await runWorkerJob(job);
    if (job === "recover") await removeAbandonedUploads();
    return result;
  });
}
