import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

async function main() {
  const { shards, closePools } = await import("../src/server/db");
  const { measureShard } = await import("../src/server/workspace-shards");
  const mb = (bytes: number) => (bytes / 1_000_000).toFixed(2);
  try {
    console.table(await Promise.all(shards.map(async shard => {
      try {
        const s = await measureShard(shard);
        if (s.readonly || s.state !== "healthy") process.exitCode = 1;
        return {
          database: s.id, workspaces: s.tenants, usedMB: mb(s.bytes),
          untilStopMB: mb(Math.max(0, s.stop - s.bytes)),
          untilQuotaMB: mb(Math.max(0, s.quota - s.bytes)),
          estimatedDaysToStop: s.forecast?.days ?? "Unavailable",
          lastVerifiedBackup: s.verifiedBackupAt ?? "Not recorded",
          schema: s.migration ?? "Untracked",
          acceptingClients: s.accept_new && !s.readonly && s.bytes < s.place,
          status: s.readonly ? "read only" : s.state,
          guard: s.installed ? "installed" : "migration pending",
        };
      } catch {
        process.exitCode = 1;
        return { database: shard.id, status: "unavailable or misconfigured" };
      }
    })));
    if (process.argv.includes("--clients")) {
      for (const shard of shards) {
        await measureShard(shard);
        const {rows: relations} = await shard.pool.query(
          `select format('%I.%I',table_schema,table_name) relation from information_schema.columns
           where column_name='tenant_id' and ((table_schema='public' and table_name like 'mori_%')
           or (table_schema='mori_private' and table_name in
             ('page_bots','bot_versions','bot_posts','ai_usage_events','onboarding')))`,
        );
        if (!relations.length) continue;
        const parts = relations.map(r => "select tenant_id,sum(pg_column_size(t)) bytes from " + r.relation + " t group by tenant_id");
        const { rows } = await shard.pool.query(`select tenant_id,sum(bytes) as bytes from (
          ${parts.join(" union all ")}
        ) levels where not exists(select 1 from mori_private.retired_tenants old
          where old.tenant_id=levels.tenant_id) group by tenant_id order by bytes desc`);
        console.table(rows.map(row => ({database:shard.id,tenant:row.tenant_id,approxRowMB:mb(row.bytes)})));
      }
    }
  } finally {
    await closePools();
  }
}

main().catch(() => {
  console.error("Unable to check database capacity. Check the server configuration.");
  process.exitCode = 1;
});
