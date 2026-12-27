import { AsyncLocalStorage } from "node:async_hooks";
import { currentPool } from "./db";

type UsageScope = {
  tenant: string;
  page?: string | null;
  contact?: string;
  purpose: "bot" | "playground" | "knowledge" | "autofill" | "indexing" | "screenshot";
};
const scope = new AsyncLocalStorage<UsageScope>();
export function withUsage<T>(context: UsageScope, work: () => Promise<T>) {
  return scope.run(context, work);
}
export function usageFields(value: unknown) {
  const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const usage = data.usage && typeof data.usage === "object" ? data.usage as Record<string, unknown> : {};
  const tokens = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
  return {
    id: typeof data.id === "string" && data.id ? data.id.slice(0, 255) : null,
    model: typeof data.model === "string" && data.model ? data.model.slice(0, 255) : null,
    input: tokens(usage.input_tokens ?? usage.prompt_tokens),
    output: tokens(usage.output_tokens ?? usage.completion_tokens),
    cost: typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0 ? usage.cost : null,
  };
}

// Persist usage before validating the application answer. A provider can charge
// for an unusable answer. Never log prompts, contact details or provider keys.
export async function recordUsage(provider: string, model: string, value: unknown, fallback?: UsageScope) {
  const active = scope.getStore() ?? fallback;
  if (!active) return;
  const usage = usageFields(value);
  await currentPool().query(
    `insert into mori_private.ai_usage_events
      (tenant_id,page_id,contact_id,provider,model,purpose,request_id,input_tokens,output_tokens,cost_usd)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict do nothing`,
    [active.tenant, active.page ?? null, active.contact ?? null, provider, usage.model || model,
      active.purpose, usage.id, usage.input, usage.output, usage.cost],
  );
}
