import { HttpError } from "./auth";
import { graphVersion, FacebookGraphError } from "./facebook";

export const facebookPagePermissions = [
  "pages_show_list", "pages_read_engagement", "pages_manage_metadata", "pages_messaging",
] as const;
export const facebookPageFields = [
  "messages", "messaging_postbacks", "messaging_referrals", "message_deliveries", "message_reads",
] as const;
export const facebookNonceCookie = "mori_oauth_nonce";
export const facebookCallbackPath = "/api/facebook/callback";

export function facebookConfiguration() {
  let origin: string;
  try {
    const url = new URL(process.env.APP_URL || "");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
    origin = url.origin;
  } catch {
    throw new HttpError(503, "Set APP_URL to the app's public address before connecting Facebook.");
  }
  if (!process.env.FACEBOOK_APP_ID || !process.env.FACEBOOK_APP_SECRET ||
    !/^[a-f\d]{64}$/i.test(process.env.TOKEN_ENCRYPTION_KEY || "")) {
    throw new HttpError(503, "Configure the Facebook app credentials and token encryption key before connecting Facebook.");
  }
  return { origin, redirectUri: new URL(facebookCallbackPath, origin).toString() };
}

export async function exchangeFacebookToken(params: Record<string, string>): Promise<string> {
  const response = await fetch(`https://graph.facebook.com/${graphVersion()}/oauth/access_token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.FACEBOOK_APP_ID!, client_secret: process.env.FACEBOOK_APP_SECRET!, ...params }),
    signal: AbortSignal.timeout(20000), cache: "no-store",
  });
  const json = await response.json();
  if (!response.ok || json.error || typeof json.access_token !== "string" || !json.access_token) {
    throw new FacebookGraphError(response.status, json.error);
  }
  return json.access_token;
}

// Never log provider messages, tokens, authorization codes, or full request URLs.
export function facebookFailureDetails(error: unknown) {
  if (error instanceof FacebookGraphError) return {
    http_status: error.httpStatus,
    ...(error.facebookCode !== undefined ? { facebook_code: error.facebookCode } : {}),
    ...(error.facebookSubcode !== undefined ? { facebook_subcode: error.facebookSubcode } : {}),
  };
  if (typeof error === "object" && error && "code" in error &&
    typeof error.code === "string" && /^[A-Z0-9_]{1,32}$/.test(error.code)) return { code: error.code };
  return {};
}
