import { safeEqual } from "@/server/crypto";
import { api } from "@/server/auth";
import { runWorkerJob } from "@/server/worker";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!process.env.CRON_SECRET || !safeEqual(request.headers.get("authorization") || "", `Bearer ${process.env.CRON_SECRET}`))
    return new Response("Unauthorized", { status: 401 });
  const job = new URL(request.url).searchParams.get("job") || "webhooks";
  if (!["recover", "webhooks", "touchpoints", "sync"].includes(job)) return new Response("Invalid job", { status: 400 });
  return api(() => runWorkerJob(job as "recover" | "webhooks" | "touchpoints" | "sync"));
}
