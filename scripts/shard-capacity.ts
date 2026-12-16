import { config } from "dotenv";
import { quotaBytes, stopBytes } from "../src/server/shard-limits";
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
          untilStopMB: mb(Math.max(0, stopBytes - s.bytes)),
          untilQuotaMB: mb(Math.max(0, quotaBytes - s.bytes)),
          status: s.readonly ? "read only" : s.state,
          guard: s.installed ? "installed" : "migration pending",
        };
      } catch {
        process.exitCode = 1;
        return { database: shard.id, status: "unavailable or misconfigured" };
      }
    })));
  } finally {
    await closePools();
  }
}

main().catch(() => {
  console.error("Unable to check database capacity. Check the server configuration.");
  process.exitCode = 1;
});
