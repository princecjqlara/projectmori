import { dispatchJob } from "@/server/scheduler";
export const runtime = "nodejs";
export const maxDuration = 300;
export const GET = dispatchJob;
export const POST = dispatchJob;
export const HEAD = () => new Response(null, { status: 405 });
