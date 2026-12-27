import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pool, transaction, currentPool } from "./db";
import { HttpError } from "./auth";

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
    output: tokens(usage.output_tokens ?? usage.completion_tokens ?? (usage.total_tokens === usage.prompt_tokens && usage.total_tokens !== undefined ? 0 : null)),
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
      (tenant_id,page_id,contact_id,provider,model,purpose,request_id,input_tokens,output_tokens,cost_usd,requested_model)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict do nothing`,
    [active.tenant, active.page ?? null, active.contact ?? null, provider, usage.model ?? model,
      active.purpose, usage.id, usage.input, usage.output, usage.cost, model],
  );
}

const perModel=z.record(z.string(),z.number().positive());
// Serialize admission and reserve a slot before provider I/O. A capped account
// has one in-flight request. A final call may exceed the remaining budget if
// the provider reports a higher charge than its configured admission reserve.
export async function meteredRequest<T>(provider:string,model:string,run:()=>Promise<T>,fallback?:UsageScope) {
  const active=scope.getStore()??fallback;
  if(!active) return run();
  const tenant=active.tenant;
  const limits=perModel.parse(JSON.parse(process.env.MORI_MODEL_LIMITS_USD||"{}"));
  const modelLimit=Object.hasOwn(limits,model)?limits[model]:null;
  const {rows:[plan]}=await pool.query(`select s.allowance,s.cost_limit_usd,s.period_start,s.period_end,
    c.archived_at is null and s.state in ('active','trial') and now()>=s.period_start and
    now()<s.period_end+s.grace_days*interval '24 hours' as active
    from mori_private.subscriptions s join mori_private.clients c using(tenant_id) where s.tenant_id=$1`,[tenant]);
  if(plan && !plan.active) throw new HttpError(409,"AI calls require an active plan.");
  const capped=!!(plan?.allowance||plan?.cost_limit_usd||modelLimit);
  const id=randomUUID();
  const reserveUSD=z.coerce.number().finite().nonnegative().parse(process.env.MORI_AI_RESERVE_USD??0);
  const reserveTokens=z.coerce.number().int().positive().parse(process.env.MORI_AI_RESERVE_TOKENS??1);
  await transaction(async db=>{
    await db.query("select pg_advisory_xact_lock(hashtext($1))",["ai:"+tenant]);
    const pending=await db.query("select 1 from mori_private.ai_reservations where tenant_id=$1 and expires_at>now()",[tenant]);
    if((pending.rowCount??0)>=(capped?1:4)) throw new HttpError(429,"AI is busy for this client. Please try again.");
    if(capped){
      const {rows:[u]}=await db.query(`select
        coalesce(sum(input_tokens+output_tokens),0) tokens,coalesce(sum(cost_usd),0) cost,
        coalesce(sum(cost_usd) filter(where coalesce(requested_model,model)=$2),0) model_cost,
        bool_or(input_tokens is null or output_tokens is null) missing_tokens,
        bool_or(cost_usd is null) missing_cost,
        bool_or(cost_usd is null and coalesce(requested_model,model)=$2) missing_model
        from mori_private.ai_usage_events where tenant_id=$1 and created_at>=coalesce($3::timestamptz,date_trunc('month',now()))`,
        [tenant,model,plan?.period_start??null]);
      if((plan?.allowance && (u.missing_tokens || Number(u.tokens)+reserveTokens>plan.allowance)) ||
         (plan?.cost_limit_usd && (u.missing_cost || Number(u.cost)>=plan.cost_limit_usd || Number(u.cost)+reserveUSD>plan.cost_limit_usd)) ||
         (modelLimit && (u.missing_model || Number(u.model_cost)>=modelLimit || Number(u.model_cost)+reserveUSD>modelLimit)))
        throw new HttpError(429,"AI budget reached or usage incomplete. Review Plan & usage.");
    }
    await db.query("insert into mori_private.ai_reservations(id,tenant_id,model,expires_at,reserved_usd,reserved_tokens) values($1,$2,$3,now()+interval '2 minutes',$4,$5)",
      [id,tenant,model,reserveUSD,reserveTokens]);
  });
  try{
    const value=await run();
    await recordUsage(provider,model,value,active);
    return value;
  }finally{
    await currentPool().query("delete from mori_private.ai_reservations where tenant_id=$1 and id=$2",[tenant,id]);
  }
}
