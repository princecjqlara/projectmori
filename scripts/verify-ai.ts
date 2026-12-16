import { config } from "dotenv";
import { jevConfiguration } from "../src/server/jev";

config({ path: ".env.local", quiet: true });

async function main() {
  const { apiKey, model, provider, url } = jevConfiguration();
  console.log(provider, model, url);
  if (provider !== "openrouter" || !apiKey)
    throw new Error("OpenRouter is not configured.");
  const check = async (path: string) => {
    const response = await fetch("https://openrouter.ai/api/v1/" + path, {
      headers: { Authorization: `Bearer ${apiKey}` },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      console.error(path, "HTTP", response.status);
      process.exitCode = 1;
      return;
    }
    return (await response.json()).data;
  };
  const [key, credits, models] = await Promise.all([
    check("key"), check("credits"), check("models?output_modalities=decisions"),
  ]);
  if (key) console.log("Key accepted. Key cap remaining:", key.limit_remaining ?? "uncapped");
  if (credits) {
    const balance = credits.total_credits - credits.total_usage;
    if (!Number.isFinite(balance)) throw new Error("Unexpected credit response.");
    console.log("Account credits available:", balance > 0 ? "yes" : "no");
  }
  if (models) {
    const listed = models.some((entry: { id: string }) => entry.id === model);
    console.log("Configured model listed for decisions:", listed);
    if (!listed) process.exitCode = 1;
  }
  console.log("Read-only checks only. No inference requested.");
}
main().catch(() => {
  console.error("OpenRouter check failed. Check configuration, network and response format.");
  process.exitCode = 1;
});
