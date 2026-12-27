import { config } from "dotenv";
import { randomBytes } from "node:crypto";
config({ path: ".env.local", quiet: true });

async function main() {
  const { pool } = await import("../src/server/db");
  const { graph, graphPages } = await import("../src/server/facebook");
  const { decrypt } = await import("../src/server/crypto");
  const { facebookConfiguration, facebookFailureDetails, facebookPageFields } = await import("../src/server/facebook-oauth");
  let failed = false;
  async function check(name: string, fn: () => Promise<string | null>) {
    try { const result = await fn(); if (result !== null) console.log(`PASS ${name}: ${result}`); }
    catch (error) { failed = true; console.log(`FAIL ${name}: ${JSON.stringify(facebookFailureDetails(error))}`); }
  }
  try {
    const { origin, redirectUri } = facebookConfiguration();
    const appId = process.env.FACEBOOK_APP_ID!;
    const appToken = `${appId}|${process.env.FACEBOOK_APP_SECRET}`;
    console.log(`Facebook callback: ${redirectUri}`);
    console.log(`Business Login configuration: ${process.env.FACEBOOK_CONFIG_ID ? "set (must issue User access tokens)" : "not set; using explicit permission scopes"}`);
    await check("Meta app credentials and domain", async () => {
      const app = await graph<{ id: string; app_domains?: string[] }>(appId, appToken, { fields: "id,app_domains" });
      const hostname = new URL(origin).hostname;
      if (app.id !== appId || !app.app_domains?.some(domain => hostname === domain || hostname.endsWith(`.${domain}`))) throw new Error();
      return "credentials accepted and app hostname registered";
    });
    await check("Meta webhook destinations and Messenger fields", async () => {
      const subscriptions = await graphPages<{ object: string; callback_url: string; active: boolean; fields: { name: string }[] }>(`${appId}/subscriptions`, appToken);
      const mismatched = subscriptions.filter(s => !s.active || s.callback_url !== origin + "/api/webhooks/facebook");
      if (mismatched.length) {
        failed = true;
        console.log("FAIL inactive or unexpected webhook destinations", mismatched.map(s => s.object));
      }
      const pages = subscriptions.filter(subscription => subscription.object === "page");
      const page = pages.find(p => p.callback_url === origin + "/api/webhooks/facebook") ?? pages[0];
      const missing = facebookPageFields.filter(field => !page?.fields?.some(entry =>
        (typeof entry === "string" ? entry : entry.name) === field));
      if (!page?.active || page.callback_url !== `${origin}/api/webhooks/facebook` || missing.length) {
        failed = true;
        console.log("FAIL Page subscription", { active: !!page?.active, callbackMatches: page?.callback_url === origin + "/api/webhooks/facebook", missing });
        return null;
      }
      return mismatched.length ? null : `${subscriptions.length} active subscriptions use the public callback, all required message fields subscribed`;
    });
    await check("Public webhook verification and signature rejection", async () => {
      const challenge = randomBytes(16).toString("hex");
      const url = new URL("/api/webhooks/facebook", origin);
      url.search = new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": process.env.FACEBOOK_WEBHOOK_VERIFY_TOKEN || "", "hub.challenge": challenge }).toString();
      const valid = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!valid.ok || await valid.text() !== challenge) throw new Error();
      url.searchParams.set("hub.verify_token", `invalid-${challenge}`);
      const invalid = await fetch(url, { signal: AbortSignal.timeout(20000) });
      const unsigned = await fetch(new URL("/api/webhooks/facebook", origin), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ object: "page", entry: [] }), signal: AbortSignal.timeout(20000),
      });
      if (invalid.status !== 403 || unsigned.status !== 401) throw new Error();
      return "valid challenge accepted; wrong verify token and unsigned events rejected";
    });
    await check("Stored Page connections", async () => {
      const { rows } = await pool.query("select id,status,token_encrypted from mori_resources where type='page'");
      if (!rows.length) {
        console.log("PENDING Stored Page connections: none stored; Page ownership and Page tokens require completing Connect Facebook in the browser");
        return null;
      }
      for (const page of rows) {
        if (page.status !== "connected") throw new Error();
        const token = decrypt(page.token_encrypted);
        const identity = await graph<{ id: string }>(page.id, token, { fields: "id" });
        const subscriptions = await graphPages<{ id: string; subscribed_fields?: string[] }>(`${page.id}/subscribed_apps`, token, { fields: "id,subscribed_fields" });
        const subscription = subscriptions.find(app => app.id === appId);
        if (identity.id !== page.id || !subscription || !facebookPageFields.every(field => subscription.subscribed_fields?.includes(field))) throw new Error();
      }
      return `${rows.length} Page token(s) accepted and Messenger subscriptions confirmed`;
    });
    console.log("Meta dashboard checks still required: exact Valid OAuth Redirect URI, app mode/review, and connecting person's Page and messaging access. App credentials alone cannot verify these.");
  } finally { await pool.end(); }
  if (failed) process.exitCode = 1;
}
main().catch(() => { console.error("Facebook checks could not finish. Check the server configuration; credentials have been omitted."); process.exitCode = 1; });
