import { config } from "dotenv";
config({ path: ".env.local", quiet: true });
async function main() {
  const { closePools, onShard, shards, transaction } = await import("../src/server/db");
  const { readdir, readFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  try {
    const target = process.argv[2] ?? "primary";
    const shard = shards.find(item => item.id === target);
    if (!shard || process.argv.length > 3) throw new Error("Unknown migration target.");
    await onShard(shard, () => transaction(async (db) => {
      await db.query("select set_config('mori.shard_id',$1,true)", [shard.id]);
      await db.query(
        "select pg_advisory_xact_lock(hashtext('mori_migrations'))",
      );
      await db.query(
        "create table if not exists public.mori_migrations (name text primary key, checksum text not null, applied_at timestamptz default now())",
      );
      await db.query(
        "revoke all on public.mori_migrations from anon,authenticated",
      );
      for (const name of (await readdir("supabase/migrations"))
        .filter((n) => n.endsWith(".sql"))
        .sort()) {
        const sql = await readFile(`supabase/migrations/${name}`, "utf8");
        const checksum = createHash("sha256").update(sql).digest("hex");
        const { rows } = await db.query(
          "select checksum from mori_migrations where name=$1",
          [name],
        );
        if (rows[0]) {
          // The original runner hashed working tree bytes, which vary across OSes.
          const lf = sql.replace(/\r\n/g, "\n");
          if (![lf, lf.replace(/\n/g, "\r\n")].some(text =>
            createHash("sha256").update(text).digest("hex") === rows[0].checksum))
            throw new Error("An applied migration was modified.");
          continue;
        }
        await db.query(sql);
        await db.query(
          "insert into mori_migrations (name,checksum) values ($1,$2)",
          [name, checksum],
        );
        console.log("Applied:", name);
      }
      const { rows } = await db.query("select shard_id from mori_private.storage");
      if (rows[0]?.shard_id !== shard.id) throw new Error("Shard identity mismatch.");
    }));
    console.log("Database migrations are up to date for", target);
  } catch (e) {
    const code =
      e && typeof e === "object" && "code" in e ? String(e.code) : "UNKNOWN";
    console.error(
      "Migration failed:",
      code,
      "(credentials hidden). Check network, project status, and DATABASE_URL.",
    );
    process.exitCode = 1;
  } finally {
    await closePools();
  }
}
main();
