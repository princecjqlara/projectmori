import { api } from "@/server/auth";
import { agencyAction, agencyOverview } from "@/server/agency";

export function GET(request: Request) {
  return api(() => agencyOverview(request));
}

export function POST(request: Request) {
  return api(() => agencyAction(request));
}
