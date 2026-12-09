import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { withTenant, apiError, HttpError } from "@/server/auth";
import { encrypt } from "@/server/crypto";
import { graphVersion } from "@/server/facebook";
import { facebookConfiguration, facebookPagePermissions, facebookNonceCookie, facebookCallbackPath } from "@/server/facebook-oauth";
export async function POST(request: Request) {
  try {
    const info = await withTenant(
      request,
      async (ctx) => ({ tenantId: ctx.tenant.id, userId: ctx.userId }),
      ["head", "admin"],
    );
    const { origin, redirectUri } = facebookConfiguration();
    const requestOrigin = request.headers.get("origin") || new URL(request.url).origin;
    if (requestOrigin !== origin) throw new HttpError(409,
      `Open ${origin} and connect Facebook there. The connection must start on the same address as the registered callback.`);
    const nonce = randomBytes(24).toString("hex");
    const state = encrypt(
      JSON.stringify({ ...info, nonce, exp: Date.now() + 10 * 60 * 1000 }),
    );
    const redirect = new URL(
      `https://www.facebook.com/${graphVersion()}/dialog/oauth`,
    );
    redirect.search = new URLSearchParams({
      client_id: process.env.FACEBOOK_APP_ID!,
      redirect_uri: redirectUri,
      state,
      scope:
        [...facebookPagePermissions, "ads_read", "ads_management", "business_management"].join(","),
      response_type: "code",
      auth_type: "rerequest",
    }).toString();
    // Business Login configurations define their own permissions and must use User access tokens.
    if (process.env.FACEBOOK_CONFIG_ID?.trim()) {
      redirect.searchParams.delete("scope");
      redirect.searchParams.set("config_id", process.env.FACEBOOK_CONFIG_ID.trim());
    }
    const response = NextResponse.json({ url: redirect.toString() }, { headers: { "Cache-Control": "no-store" } });
    response.cookies.set(facebookNonceCookie, nonce, {
      httpOnly: true,
      secure: origin.startsWith("https:"),
      sameSite: "lax",
      maxAge: 600,
      path: facebookCallbackPath,
    });
    return response;
  } catch (e) {
    return apiError(e);
  }
}
