import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { decrypt, encrypt, safeEqual } from "@/server/crypto";
import { graph, graphPages } from "@/server/facebook";
import { workspaceShard, withPageClaim, checkWritable } from "@/server/workspace-shards";
import { onShard, type Shard, transaction, audit } from "@/server/db";
import {
  exchangeFacebookToken, facebookConfiguration, facebookFailureDetails,
  facebookPageFields, facebookPagePermissions, facebookNonceCookie, facebookCallbackPath,
} from "@/server/facebook-oauth";
import type { FacebookConnectionIssue } from "@/lib/facebook-connection";

type Page = { id: string; name: string; access_token?: string };
type Account = { id: string; name: string; currency: string; timezone_name: string };
const stateSchema = z.object({
  tenantId: z.uuid(), userId: z.uuid(), nonce: z.string().regex(/^[a-f\d]{48}$/), exp: z.number().finite(),
});

export async function GET(request: NextRequest) {
  // Return to the browser's address even if APP_URL is misconfigured.
  const home = new URL("/", request.url);
  const issues = new Set<FacebookConnectionIssue>();
  let stage: FacebookConnectionIssue = "configuration";
  let destination: Shard | undefined;
  let actor: z.infer<typeof stateSchema> | undefined;
  let connectedPages = 0, connectedAccounts = 0;
  const report = (issue: FacebookConnectionIssue, error?: unknown, pageId?: string) => {
    issues.add(issue);
    console.error("Mori Facebook connection:", { stage: issue, ...facebookFailureDetails(error), ...(pageId ? { page_id: pageId } : {}) });
  };
  try {
    const { redirectUri, origin } = facebookConfiguration();
    stage = "authorization";
    if (new URL(request.url).origin !== origin) throw new Error();
    const params = request.nextUrl.searchParams;
    const state = stateSchema.parse(JSON.parse(decrypt(params.get("state") || "")));
    const nonce = request.cookies.get(facebookNonceCookie)?.value;
    if (!nonce || !safeEqual(nonce, state.nonce) || state.exp <= Date.now()) throw new Error();
    stage = "administrator";
    const shard = destination = await workspaceShard(state.tenantId);
    const membership = await shard.pool.query(
      "select role from mori_memberships where tenant_id=$1 and user_id=$2",
      [state.tenantId, state.userId],
    );
    if (!["head", "admin"].includes(membership.rows[0]?.role)) throw new Error();
    await checkWritable(shard.pool);
    actor = state;
    stage = "cancelled";
    if (params.has("error")) throw new Error();
    stage = "code";
    const code = params.get("code");
    if (!code) throw new Error();
    stage = "token_exchange";
    const short = await exchangeFacebookToken({ redirect_uri: redirectUri, code });
    stage = "token_extension";
    const token = await exchangeFacebookToken({ grant_type: "fb_exchange_token", fb_exchange_token: short });
    stage = "permissions";
    const permissions = await graphPages<{ permission: string; status: string }>("me/permissions", token);
    const granted = new Set(permissions.filter(p => p.status === "granted").map(p => p.permission));

    if (facebookPagePermissions.every(permission => granted.has(permission))) {
      let pages: Page[] = [];
      try {
        pages = await graphPages<Page>("me/accounts", token, { fields: "id,name,access_token" });
        if (!pages.length) report("no_pages");
      } catch (error) { report("page_discovery", error); }
      for (const page of pages) {
        let pageStage: FacebookConnectionIssue = "page_access";
        try {
          const pageToken = page.access_token;
          if (!pageToken) throw new Error();
          // Save Pages independently so another Page or ad account cannot roll them back.
          await onShard(shard, () => withPageClaim(page.id, () => transaction(async db => {
            pageStage = "administrator";
            const current = await db.query(
              "select role from mori_memberships where tenant_id=$1 and user_id=$2 for share",
              [state.tenantId, state.userId],
            );
            if (!["head", "admin"].includes(current.rows[0]?.role)) throw new Error();
            pageStage = "page_conflict";
            const conflict = await db.query(
              "select tenant_id from mori_resources where id=$1 and type='page' and tenant_id<>$2",
              [page.id, state.tenantId],
            );
            if (conflict.rowCount) throw new Error();
            pageStage = "page_subscription";
            const subscription = await graph<{ success: boolean | string }>(
              `${page.id}/subscribed_apps`, pageToken,
              { subscribed_fields: facebookPageFields.join(",") }, "POST",
            );
            if (subscription.success !== true && subscription.success !== "true") throw new Error();
            pageStage = "page_verification";
            const apps = await graphPages<{ id: string; subscribed_fields?: string[] }>(
              `${page.id}/subscribed_apps`, pageToken, { fields: "id,subscribed_fields" },
            );
            const app = apps.find(app => app.id === process.env.FACEBOOK_APP_ID);
            if (!app || !facebookPageFields.every(field => app.subscribed_fields?.includes(field))) throw new Error();
            pageStage = "page_save";
            await db.query(
              "insert into mori_resources (tenant_id,id,name,type,token_encrypted,connected_by) values ($1,$2,$3,'page',$4,$5) on conflict (tenant_id,id) do update set name=excluded.name,token_encrypted=excluded.token_encrypted,status='connected',connected_by=excluded.connected_by,updated_at=now()",
              [state.tenantId, page.id, page.name, encrypt(pageToken), state.userId],
            );
            await audit(db, state.tenantId, state.userId, "facebook.page_connected", { page_id: page.id });
          })));
          connectedPages++;
        } catch (error) {
          const details = facebookFailureDetails(error);
          report("code" in details && details.code === "23505" ? "page_conflict" : pageStage, error, page.id);
        }
      }
    } else report("permissions");

    // Ads are optional: a failed import must not undo Messenger connections.
    if (granted.has("ads_read") || granted.has("ads_management")) {
      try {
        const accounts = await graphPages<Account>("me/adaccounts", token, { fields: "id,name,currency,timezone_name" });
        await onShard(shard, () => transaction(async db => {
          const current = await db.query(
            "select role from mori_memberships where tenant_id=$1 and user_id=$2 for share",
            [state.tenantId, state.userId],
          );
          if (!["head", "admin"].includes(current.rows[0]?.role)) throw new Error();
          for (const account of accounts) await db.query(
            "insert into mori_resources (tenant_id,id,name,type,currency,timezone,token_encrypted,connected_by) values ($1,$2,$3,'ad_account',$4,$5,$6,$7) on conflict (tenant_id,id) do update set name=excluded.name,currency=excluded.currency,timezone=excluded.timezone,token_encrypted=excluded.token_encrypted,status='connected',connected_by=excluded.connected_by,updated_at=now()",
            [state.tenantId, account.id, account.name, account.currency, account.timezone_name, encrypt(token), state.userId],
          );
          if (accounts.length) await audit(db, state.tenantId, state.userId, "facebook.ad_accounts_connected", { ad_accounts: accounts.length });
        }));
        connectedAccounts = accounts.length;
      } catch (error) { report("ad_accounts", error); }
    } else report("ad_accounts");
    home.searchParams.set("facebook", connectedPages + connectedAccounts ? (issues.size ? "partial" : "connected") : "failed");
  } catch (error) {
    report(stage, error);
    home.searchParams.set("facebook", "failed");
  }
  if (actor && destination) {
    try {
      await audit(destination.pool, actor.tenantId, actor.userId, `facebook.${home.searchParams.get("facebook")}`, {
        pages: connectedPages, ad_accounts: connectedAccounts, issues: [...issues],
      });
    } catch (error) {
      console.error("Mori Facebook audit failed:", facebookFailureDetails(error));
    }
  }
  if (issues.size) home.searchParams.set("facebook_issues", [...issues].join(","));
  const response = NextResponse.redirect(home);
  response.cookies.set(facebookNonceCookie, "", {
    httpOnly: true, secure: home.protocol === "https:", sameSite: "lax", maxAge: 0, path: facebookCallbackPath,
  });
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}
