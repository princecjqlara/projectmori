import { config } from "dotenv";
import { z } from "zod";
config({ path: ".env.local", quiet: true });
async function run() {
  const [id,target,mode,...extra] = process.argv.slice(2);
  z.uuid().parse(id);
  if (!target || extra.length || (mode && mode !== "--apply-offline")) throw new Error();
  const { closePools } = await import("../src/server/db");
  const { moveClient } = await import("../src/server/move-client");
  try {
    console.log(await moveClient(id,target,mode === "--apply-offline"));
  } finally { await closePools(); }
}
run().catch(() => {
  console.error("Move failed. Verify archived status, drained jobs, target capacity and route state. Keep any frozen copy offline.");
  process.exitCode = 1;
});
