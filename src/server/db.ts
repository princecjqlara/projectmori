import { AsyncLocalStorage } from "node:async_hooks";
import { shardConfig } from "./shard-limits";
import { Pool, types, type PoolClient } from "pg";
import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { join } from "node:path";
// All application integer amounts are bounded below Number.MAX_SAFE_INTEGER.
types.setTypeParser(20, (value) => Number(value));
types.setTypeParser(1700, (value) => Number(value));
types.setTypeParser(1082, (value) => value);
types.setTypeParser(1184, (value) => new Date(value).toISOString());

function createPool(connectionString: string | undefined) {
  const pool = new Pool({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 12000,
    idleTimeoutMillis: process.env.VERCEL ? 5000 : 30000,
    ssl: {
      rejectUnauthorized: true,
      ca: [
        ...rootCertificates,
        readFileSync(join(process.cwd(), "config/supabase-ca.crt"), "utf8"),
      ],
    },
  });
  // pg removes a broken idle connection itself. Handle the event so a network
  // reset does not crash the worker or dump connection details into its logs.
  pool.on("error", (error: Error & { code?: string }) => {
    const code = /^[A-Z0-9_]{1,32}$/.test(error.code || "")
      ? error.code
      : "CONNECTION_ERROR";
    console.error("Mori idle database connection closed:", code);
  });
  return pool;
}

export type Shard = { id: string; pool: Pool };

function createRegistry() {
  const extra = shardConfig(process.env.DATABASE_URL, process.env.MORI_SHARD_URLS);
  return {
    scope: new AsyncLocalStorage<Shard>(),
    shards: [
      { id: "primary", pool: createPool(process.env.DATABASE_URL) },
      ...extra.map(({ id, url }) => ({ id, pool: createPool(url) })),
    ],
  };
}

// Share the scope with lazy-loaded server modules and development reloads.
const globalDb = globalThis as unknown as { moriRegistry?: ReturnType<typeof createRegistry> };
const { shards, scope } = globalDb.moriRegistry ??= createRegistry();
export { shards };
export const pool = shards[0].pool;
export const currentShard = () => scope.getStore() ?? shards[0];
export const currentPool = () => currentShard().pool;
export function onShard<T>(shard: Shard, work: () => T): T {
  return scope.run(shard, work);
}
export async function closePools() {
  await Promise.all(shards.map(shard => shard.pool.end()));
}

export type DB = Pick<PoolClient, "query">;
export async function transaction<T>(
  fn: (db: PoolClient) => Promise<T>,
  userId?: string,
  consistentRead = false,
): Promise<T> {
  const db = await currentPool().connect();
  let discard = false;
  try {
    await db.query(consistentRead ? "begin isolation level repeatable read read only" : "begin");
    if (userId) {
      await db.query("set local role authenticated");
      await db.query("select set_config('request.jwt.claims',$1,true)", [
        JSON.stringify({ sub: userId, role: "authenticated" }),
      ]);
    }
    const result = await fn(db);
    await db.query("commit");
    return result;
  } catch (error) {
    // A broken connection fails the rollback too; never let it mask the real error.
    try {
      await db.query("rollback");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    db.release(discard);
  }
}
export async function audit(
  db: DB,
  tenantId: string,
  actorId: string | null,
  action: string,
  details: Record<string, unknown> = {},
) {
  await db.query(
    "insert into mori_audit (tenant_id,actor_id,action,details) values ($1,$2,$3,$4)",
    [tenantId, actorId, action, JSON.stringify(details)],
  );
}
