import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { decrypt, encrypt, safeEqual } from "@/server/crypto";
import { graphPages } from "@/server/facebook";
import { workspaceShard } from "@/server/workspace-shards";
import { transaction, audit } from "@/server/db";
import { requireFacebookEmployee } from "@/server/facebook-access";
import {
  exchangeFacebookToken, facebookConfiguration, facebookFailureDetails,
  facebookPagePermissions, facebookNonceCookie, facebookCallbackPath,
} from "@/server/facebook-oauth";
import type { FacebookConnectionIssue } from "@/lib/facebook-connection";

type Page = { id: string; name: string; access_token?: string };
type Account = { id: string; name: string; currency: string; timezone_name: string };
const stateSchema = z.object({
  tenantId: z.uuid().nullable(), orgId: z.uuid(), userId: z.uuid(), nonce: z.string().regex(/^[a-f\d]{48}$/), exp: z.number().finite(),
});

export async function GET(request: NextRequest) {
  // Return to the browser's address even if APP_URL is misconfigured.
  const home = new URL("/", request.url);
  const issues = new Set<FacebookConnectionIssue>();
  let stage: FacebookConnectionIssue = "configuration";
  let actor: z.infer<typeof stateSchema> | undefined;
  let foundPages = 0, foundAccounts = 0;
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
    await requireFacebookEmployee(state.userId, state.tenantId, state.orgId);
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

    const candidates: {
      id: string; kind: string; name: string; token: string; currency?: string; timezone?: string;
    }[] = [];
    if (facebookPagePermissions.every(permission => granted.has(permission))) {
      let pages: Page[] = [];
      try {
        pages = await graphPages<Page>("me/accounts", token, { fields: "id,name,access_token" });
        if (!pages.length) report("no_pages");
      } catch (error) { report("page_discovery", error); }
      for (const page of pages) {
        if (!page.access_token) report("page_access");
        else candidates.push({ id: page.id, kind: "page", name: page.name, token: page.access_token });
      }
    } else report("permissions");

    // Ads are optional: a failed import must not undo Messenger connections.
    if (granted.has("ads_read") || granted.has("ads_management")) {
      try {
        const accounts = await graphPages<Account>("me/adaccounts", token, { fields: "id,name,currency,timezone_name" });
        for (const account of accounts) candidates.push({
          id: account.id, kind: "ad_account", name: account.name, token,
          currency: account.currency, timezone: account.timezone_name,
        });
      } catch (error) { report("ad_accounts", error); }
    } else report("ad_accounts");
    stage = "administrator";
    await requireFacebookEmployee(state.userId, state.tenantId, state.orgId);
    stage = "page_save";
    // No Page is subscribed and no client token is replaced by discovery.
    // A new authorization invalidates all of this employee's earlier choices.
    await transaction(async db => {
      await db.query("select pg_advisory_xact_lock(hashtext($1))", ["fb-discovery:" + state.userId]);
      await db.query("delete from mori_private.facebook_candidates where org_id=$1 and user_id=$2", [state.orgId, state.userId]);
      for (const item of candidates) await db.query(
        `insert into mori_private.facebook_candidates
         (org_id,user_id,facebook_id,kind,name,token_encrypted,currency,timezone)
         values($1,$2,$3,$4,$5,$6,$7,$8)`,
        [state.orgId, state.userId, item.id, item.kind, item.name, encrypt(item.token),
          item.currency ?? null, item.timezone ?? null],
      );
    });
    foundPages = candidates.filter(c => c.kind === "page").length;
    foundAccounts = candidates.length - foundPages;
    home.searchParams.set("facebook", candidates.length ? (issues.size ? "partial" : "discovered") : "failed");
  } catch (error) {
    report(stage, error);
    home.searchParams.set("facebook", "failed");
  }
  if (actor?.tenantId) {
    home.searchParams.set("client", actor.tenantId);
    try {
      await audit((await workspaceShard(actor.tenantId)).pool, actor.tenantId, actor.userId, `facebook.${home.searchParams.get("facebook")}`, {
        pages: foundPages, ad_accounts: foundAccounts, issues: [...issues],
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
