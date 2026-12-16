import { dispatchJob } from "@/server/scheduler";

export const runtime = "nodejs";
export const maxDuration = 300;

export const POST = dispatchJob;
