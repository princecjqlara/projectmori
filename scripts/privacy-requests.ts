import { config } from "dotenv";
import { z } from "zod";
import { decrypt } from "../src/server/crypto";
config({ path: ".env.local", quiet: true });

async function main() {
  const { pool, closePools } = await import("../src/server/db");
  const [action = "list", reference] = process.argv.slice(2);
  try {
    if (action === "list") {
      const { rows } = await pool.query(
        "select reference,submitted_at from mori_private.privacy_requests order by submitted_at",
      );
      console.table(rows);
      return;
    }
    if (!["read", "close"].includes(action) || !z.uuid().safeParse(reference).success)
      throw new Error();
    if (action === "read") {
      const { rows: [row] } = await pool.query(
        "select payload_encrypted from mori_private.privacy_requests where reference=$1", [reference],
      );
      console.log(row ? JSON.stringify(JSON.parse(decrypt(row.payload_encrypted)), null, 2) : "Request not found.");
      return;
    }
    const result = await pool.query("delete from mori_private.privacy_requests where reference=$1", [reference]);
    console.log(result.rowCount ? "Removed the request from the inbox." : "Request not found.");
  } finally {
    await closePools();
  }
}
main().catch(() => {
  console.error("Check database access and usage: npm run privacy -- [list | read <uuid> | close <uuid>]");
  process.exitCode = 1;
});
