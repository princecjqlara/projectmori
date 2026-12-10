import { safeEqual } from "@/server/crypto";
import { runWorkerJob } from "@/server/worker";
import { api } from "@/server/auth";
export const runtime = "nodejs";
// Vercel cron fires GET; schedulers may use POST. Both run one bounded job.
async function dispatch(request: Request) {
  if (
    !process.env.CRON_SECRET ||
    !safeEqual(
      request.headers.get("authorization") || "",
      `Bearer ${process.env.CRON_SECRET}`,
    )
  )
    return new Response("Unauthorized", { status: 401 });
  const job = new URL(request.url).searchParams.get("job") as
    | "recover"
    | "webhooks"
    | "touchpoints"
    | "sync"
    | null;
  return api(() => runWorkerJob(job ?? "webhooks"));
}
export async function GET(request: Request) {
  return dispatch(request);
}
export async function POST(request: Request) {
  return dispatch(request);
}
