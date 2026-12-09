export const facebookConnectionIssues = {
  configuration: "Facebook is not configured correctly on the server. Check APP_URL, the Meta app credentials, and the token encryption key.",
  authorization: "Facebook authorization expired or could not be verified. Start Connect Facebook again in the same browser and on the same app address.",
  cancelled: "Facebook authorization was cancelled or declined. Try again and allow access to the Pages you want to connect.",
  administrator: "Your workspace administrator access has changed. Ask a workspace head or admin to connect Facebook.",
  code: "Facebook did not return an authorization code. Check the exact callback URL in Meta and try again.",
  token_exchange: "Facebook could not exchange the authorization code. Check the Meta app credentials and exact callback URL, then start a new connection.",
  token_extension: "Facebook could not extend the access token. Start a new connection and check the Meta app configuration.",
  permissions: "Facebook has not granted the required Page permissions. Allow pages_show_list, pages_read_engagement, pages_manage_metadata, and pages_messaging, then reconnect.",
  no_pages: "Facebook returned no Pages. Select the Page when authorizing Mori and check that your Facebook account has access to manage the Page and its messages.",
  page_discovery: "Mori could not list your Facebook Pages. Check Page permissions, the app's access level, and your Page access, then reconnect.",
  page_access: "A Page did not provide a usable Page access token. Check your Facebook account's access to that Page and reconnect.",
  page_conflict: "A Page is already connected to another Mori workspace. Use that workspace or ask its administrator to resolve ownership before reconnecting.",
  page_subscription: "Mori could not subscribe a Page to Messenger events. Check pages_manage_metadata, pages_messaging, Page access, and the Meta app's Messenger setup.",
  page_verification: "Facebook did not confirm the Page's Messenger subscription. Check the Meta webhook setup and reconnect before relying on message delivery.",
  page_save: "Mori could not save a Page connection. Try again; if it continues, check the server's database connection.",
  ad_accounts: "Ad accounts could not be connected. Check ads_read or ads_management and your ad-account access, then reconnect. Any successfully connected Pages are saved.",
  unexpected: "Facebook connection could not be completed. Try again or check the server's Facebook connection diagnostics.",
} as const;

export type FacebookConnectionIssue = keyof typeof facebookConnectionIssues;
export type FacebookConnectionNotice = { message: string; tone: "success" | "error" };

export function facebookConnectionNotice(params: URLSearchParams): FacebookConnectionNotice | null {
  const result = params.get("facebook");
  if (!result) return null;
  const issues = [...new Set((params.get("facebook_issues") || "").split(","))]
    .filter((issue): issue is FacebookConnectionIssue => Object.hasOwn(facebookConnectionIssues, issue));
  if (result === "connected") return {
    message: "Facebook accounts connected. Assign resources to your team in Team & access.", tone: "success",
  };
  const detail = issues.map(issue => facebookConnectionIssues[issue]).join(" ");
  return {
    message: (result === "partial" ? "Facebook connected with some items needing attention. " : "") +
      (detail || facebookConnectionIssues.unexpected), tone: "error",
  };
}
