import { runWorkerJob } from "@/server/worker";
import { api } from "@/server/auth";
export const runtime = "nodejs";
// Vercel cron fires GET; schedulers may use POST. Both run one bounded job.
// No secret: each call runs one bounded job and the database lock prevents
// concurrent ticks.
async function dispatch(request: Request) {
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
