import { config } from "dotenv";
config({ path: ".env.local", quiet: true });
async function main() {
  const { closePools } = await import("../src/server/db");
  const { backfillRoutes } = await import("../src/server/route-backfill");
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args.length && args[0] !== "--apply")) throw new Error();
    console.log(await backfillRoutes(args[0] === "--apply"));
  } finally { await closePools(); }
}
main().catch(() => {
  console.error("Directory check failed. Verify configuration, migrations, shard identity and ownership conflicts.");
  process.exitCode = 1;
});
