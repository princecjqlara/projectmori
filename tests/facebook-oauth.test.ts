import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { query, transaction, audit, getUser, graph, graphPages } = vi.hoisted(() => ({
  query: vi.fn(), transaction: vi.fn(), audit: vi.fn(), getUser: vi.fn(), graph: vi.fn(), graphPages: vi.fn(),
}));
vi.mock("../src/server/agency-access", () => ({
  findEmployee: async (id: string) => (await query("employee", [id])).rows[0],
}));
vi.mock("../src/server/db", () => ({ pool: { query }, transaction, audit, onShard: (_: unknown, run: () => unknown) => run() }));
vi.mock("../src/server/workspace-shards", () => ({
  workspaceShard: async () => ({ pool: { query } }),
  withPageClaim: (_: string, _tenant: string, run: () => unknown) => run(),
  checkWritable: vi.fn(),
}));
vi.mock("../src/server/auth", async importOriginal => ({ ...await importOriginal<object>(), getUser }));
vi.mock("../src/server/facebook", async importOriginal => ({ ...await importOriginal<object>(), graph, graphPages }));

import { POST as assign, PATCH as transfer } from "../src/app/api/facebook/pages/route";
import { GET } from "../src/app/api/facebook/callback/route";
import { POST } from "../src/app/api/facebook/connect/route";
import { decrypt, encrypt } from "../src/server/crypto";
import { FacebookGraphError } from "../src/server/facebook";
import { facebookPageFields, facebookPagePermissions } from "../src/server/facebook-oauth";
import { facebookConnectionNotice } from "../src/lib/facebook-connection";

const origin = "https://mori.example";
const orgId = "4d33d87b-5447-4df3-a213-fdd8116b706a";
const candidateId = "d3ccacaa-2801-4781-88cf-05a6de8f8669";
const tenantId = "d8b273d4-aa80-4e4b-8c78-d522fd56db59";
const userId = "f8f2d103-21f6-4ffd-833b-71f1f0d8a324";
const nonce = "a".repeat(48);
const page = { id: "page-one", name: "First Page", access_token: "private-page-token" };
const account = { id: "act_one", name: "Ads", currency: "PHP", timezone_name: "Asia/Manila" };
let permissions: { permission: string; status: string }[];
let pages: typeof page[];
let accounts: typeof account[];
let fetchMock: ReturnType<typeof vi.fn>;
let log: ReturnType<typeof vi.spyOn>;

function callback(options: { state?: string; cookie?: string | null; params?: Record<string, string>; exp?: number } = {}) {
  const url = new URL("/api/facebook/callback", origin);
  url.search = new URLSearchParams({
    state: options.state ?? encrypt(JSON.stringify({ tenantId, userId, orgId, nonce, exp: options.exp ?? Date.now() + 600000 })),
    code: "private-authorization-code", ...options.params,
  }).toString();
  return new NextRequest(url, { headers: options.cookie === null ? {} : { Cookie: `mori_oauth_nonce=${options.cookie ?? nonce}` } });
}
function result(response: Response) { return new URL(response.headers.get("location")!).searchParams; }
function assignPage() {
  return assign(new Request(origin + "/api/facebook/pages", {
    method: "POST", headers: { "x-tenant-id": tenantId }, body: JSON.stringify({ candidateId }),
  }));
}
function candidates() { return query.mock.calls.filter(([sql]) => sql.startsWith("insert into mori_private.facebook_candidates")); }
function inserts() { return query.mock.calls.filter(([sql]) => sql.startsWith("insert into mori_resources")); }

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("APP_URL", origin);
  vi.stubEnv("FACEBOOK_APP_ID", "12345");
  vi.stubEnv("FACEBOOK_APP_SECRET", "private-app-secret");
  vi.stubEnv("FACEBOOK_CONFIG_ID", "");
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", "ab".repeat(32));
  permissions = [...facebookPagePermissions, "ads_read", "ads_management"].map(permission => ({ permission, status: "granted" }));
  pages = [{ ...page }]; accounts = [{ ...account }];
  query.mockImplementation(async (sql: string) => {
    if (sql === "employee") return { rows: [{ role: "member", user_id: userId, org_id: orgId }] };
    if (sql.includes("from mori_memberships")) return { rows: [{ role: "member" }], rowCount: 1 };
    if (sql.includes("from mori_private.clients")) return { rows: [{}], rowCount: 1 };
    if (sql.includes("from mori_private.facebook_candidates")) return { rows: [{
      id: candidateId, kind: "page", facebook_id: page.id, name: page.name, token_encrypted: encrypt(page.access_token),
    }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  transaction.mockImplementation(async fn => fn({ query }));
  audit.mockResolvedValue(undefined);
  getUser.mockResolvedValue({ id: userId });
  graph.mockResolvedValue({ success: true });
  graphPages.mockImplementation(async (path: string) => {
    if (path === "me/permissions") return permissions;
    if (path === "me/accounts") return pages;
    if (path === "me/adaccounts") return accounts;
    if (path.endsWith("/subscribed_apps")) return [{ id: "12345", subscribed_fields: [...facebookPageFields] }];
    throw new Error("Unexpected Graph request");
  });
  fetchMock = vi.fn().mockImplementation(async (_url, init) => Response.json({
    access_token: init.body.get("grant_type") ? "private-long-token" : "private-short-token",
  }));
  vi.stubGlobal("fetch", fetchMock);
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Facebook connection setup", () => {
  it("normalizes the callback, retries declined permissions, and binds encrypted state to a secure cookie", async () => {
    vi.stubEnv("APP_URL", `${origin}/`);
    const response = await POST(new Request(`${origin}/api/facebook/connect`, { method: "POST", headers: { "x-tenant-id": tenantId } }));
    expect(response.status).toBe(200);
    const url = new URL((await response.json()).url);
    expect(url.searchParams.get("redirect_uri")).toBe(`${origin}/api/facebook/callback`);
    expect(url.searchParams.get("auth_type")).toBe("rerequest");
    expect(url.searchParams.get("scope")?.split(",")).toEqual([
      ...facebookPagePermissions, "ads_read", "ads_management", "business_management",
    ]);
    const state = JSON.parse(decrypt(url.searchParams.get("state")!));
    expect(state).toMatchObject({ tenantId, userId });
    expect(response.headers.get("set-cookie")).toContain(`mori_oauth_nonce=${state.nonce}`);
    expect(response.headers.get("set-cookie")).toContain("Path=/api/facebook/callback");
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("set-cookie")).toContain("Secure");
    expect(state.orgId).toBe(orgId);
  });
  it("supports a Business Login User access token configuration", async () => {
    vi.stubEnv("FACEBOOK_CONFIG_ID", "6789");
    const response = await POST(new Request(`${origin}/api/facebook/connect`, { method: "POST", headers: { "x-tenant-id": tenantId } }));
    const url = new URL((await response.json()).url);
    expect(url.searchParams.get("config_id")).toBe("6789");
    expect(url.searchParams.has("scope")).toBe(false);
    expect(url.searchParams.get("response_type")).toBe("code");
  });
  it("rejects a connection that starts on a different host before setting a cookie", async () => {
    const response = await POST(new Request("http://127.0.0.1:3000/api/facebook/connect", { method: "POST" }));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain(origin);
    expect(response.headers.get("set-cookie")).toBeNull();
  });
  it.each(["APP_URL", "FACEBOOK_APP_ID", "FACEBOOK_APP_SECRET", "TOKEN_ENCRYPTION_KEY"])("fails early for missing %s", async key => {
    vi.stubEnv(key, "");
    expect((await POST(new Request(`${origin}/api/facebook/connect`, { method: "POST", headers: { "x-tenant-id": tenantId } }))).status).toBe(503);
  });
});

describe("Facebook Page callback", () => {
  it("stages encrypted credentials without assigning Pages, replacing tokens or subscribing", async () => {
    const response = await GET(callback());
    expect(result(response).get("facebook")).toBe("discovered");
    expect(inserts()).toHaveLength(0);
    expect(candidates()).toHaveLength(2);
    expect(decrypt(candidates()[0][1][5])).toBe(page.access_token);
    expect(decrypt(candidates()[1][1][5])).toBe("private-long-token");
    expect(candidates()[0][1].slice(0,4)).toEqual([orgId,userId,page.id,"page"]);
    expect(graph).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.anything(),tenantId,userId,"facebook.discovered",{pages:1,ad_accounts:1,issues:[]});
    expect(response.headers.get("set-cookie")).toContain("Path=/api/facebook/callback");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("only subscribes and assigns the selected Page, with an encrypted token", async () => {
    expect((await assignPage()).status).toBe(200);
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0][1].slice(0,3)).toEqual([tenantId,page.id,"page"]);
    expect(decrypt(inserts()[0][1][4])).toBe(page.access_token);
    expect(graphPages).toHaveBeenCalledWith(page.id+"/subscribed_apps", page.access_token, { fields: "id,subscribed_fields" });
    expect(query.mock.calls.some(([sql]) => sql.startsWith("insert into mori_assignments"))).toBe(true);
  });
  it("keeps a Page available when ad discovery fails", async () => {
    const normal = graphPages.getMockImplementation()!;
    graphPages.mockImplementation(async (...args) => {
      if (args[0] === "me/adaccounts") throw new FacebookGraphError(403, { code: 200 });
      return normal(...args);
    });
    const params = result(await GET(callback()));
    expect(params.get("facebook")).toBe("partial");
    expect(params.get("facebook_issues")).toBe("ad_accounts");
    expect(candidates()).toHaveLength(1);
    expect(inserts()).toHaveLength(0);
  });
  it("still allows discovery before a client is selected", async () => {
    const response = await POST(new Request(origin+"/api/facebook/connect", { method:"POST" }));
    const url = new URL((await response.json()).url);
    const state = JSON.parse(decrypt(url.searchParams.get("state")!));
    expect(state.tenantId).toBeNull();
    expect(result(await GET(callback({state:url.searchParams.get("state")!,cookie:state.nonce}))).get("facebook")).toBe("discovered");
    expect(audit).not.toHaveBeenCalled();
  });
  it("prevents clients without employee access from connecting or assigning", async () => {
    query.mockResolvedValue({ rows: [], rowCount: 0 });
    expect((await POST(new Request(origin+"/api/facebook/connect", { method:"POST" }))).status).toBe(403);
    expect((await assignPage()).status).toBe(403);
    expect(graph).not.toHaveBeenCalled();
  });
  it("only lets the Head initiate a Page transfer", async () => {
    const response = await transfer(new Request(origin+"/api/facebook/pages", {
      method:"PATCH", headers:{"x-tenant-id":tenantId}, body:JSON.stringify({pageId:page.id, destination:orgId}),
    }));
    expect(response.status).toBe(403);
    expect(graph).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([sql])=>sql.startsWith("update"))).toBe(false);
  });
  it("re-checks employee permission after discovery", async () => {
    const normal = query.getMockImplementation()!;
    let registrations=0;
    query.mockImplementation(async (...args) => args[0] === "employee" && ++registrations===2
      ? { rows: [] } : normal(...args));
    expect(result(await GET(callback())).get("facebook_issues")).toBe("administrator");
    expect(candidates()).toHaveLength(0);
  });
  it("cannot recover a hidden Page through the reconnect endpoint", async () => {
    const normal = query.getMockImplementation()!;
    query.mockImplementation(async (...args) => args[0].includes("from mori_resources where tenant_id=")
      ? { rows: [{type:"page"}], rowCount: 1 } : normal(...args));
    expect((await assignPage()).status).toBe(403);
    expect(inserts()).toHaveLength(0);
    expect(graph).not.toHaveBeenCalled();
  });
  it("does not roll back discovery when the summary audit is unavailable", async () => {
    audit.mockRejectedValue(new Error("private audit details"));
    expect(result(await GET(callback())).get("facebook")).toBe("discovered");
    expect(candidates()).toHaveLength(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private audit details");
  });
  it("does not report success when Facebook returns no Pages or ad accounts", async () => {
    pages = []; accounts = [];
    const params = result(await GET(callback()));
    expect(params.get("facebook")).toBe("failed");
    expect(params.get("facebook_issues")).toBe("no_pages");
    expect(inserts()).toHaveLength(0);
  });
  it("reports denied Page permissions while still connecting available ads", async () => {
    permissions.find(p => p.permission === "pages_messaging")!.status = "declined";
    const params = result(await GET(callback()));
    expect(params.get("facebook")).toBe("partial");
    expect(params.get("facebook_issues")).toBe("permissions");
    expect(graph).not.toHaveBeenCalled();
    expect(candidates()).toHaveLength(1);
    expect(candidates()[0][1][3]).toBe("ad_account");
  });
  it("skips Pages without access tokens", async () => {
    accounts = [];
    pages = [{ ...page, access_token: "" }];
    expect(result(await GET(callback())).get("facebook_issues")).toBe("page_access");
    expect(candidates()).toHaveLength(0);
  });
  it.each(["page_subscription", "page_verification"])("does not save an unverified Page: %s", async issue => {
    if (issue === "page_subscription") graph.mockResolvedValue({ success: false });
    if (issue === "page_verification") graphPages.mockResolvedValue([{ id:"12345", subscribed_fields:["messages"] }]);
    expect((await assignPage()).status).toBe(502);
    expect(inserts()).toHaveLength(0);
  });
  it.each(["missing_cookie", "wrong_cookie", "expired", "malformed"])("rejects invalid state before exchanging tokens: %s", async kind => {
    const options = kind === "missing_cookie" ? { cookie: null } : kind === "wrong_cookie" ? { cookie: "wrong" }
      : kind === "expired" ? { exp: Date.now() - 1 } : { state: "malformed" };
    const response = await GET(callback(options));
    expect(result(response).get("facebook_issues")).toBe("authorization");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });
  it("reports cancellation and clears the cookie", async () => {
    const response = await GET(callback({ params: { error: "access_denied", error_description: "untrusted provider text" } }));
    expect(result(response).get("facebook_issues")).toBe("cancelled");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(JSON.stringify(log.mock.calls)).not.toContain("untrusted provider text");
  });
  it("rejects removed administrator access before token exchange", async () => {
    query.mockResolvedValue({ rows: [{ role: "member" }], rowCount: 1 });
    expect(result(await GET(callback())).get("facebook_issues")).toBe("administrator");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("reports missing authorization codes", async () => {
    expect(result(await GET(callback({ params: { code: "" } }))).get("facebook_issues")).toBe("code");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(["token_exchange", "token_extension"])("records safe diagnostics for %s without leaking secrets", async issue => {
    const failure = () => Response.json({ error: { code: 190, error_subcode: 463, message: "private-provider-message" } }, { status: 400 });
    if (issue === "token_exchange") fetchMock.mockResolvedValueOnce(failure());
    else fetchMock.mockResolvedValueOnce(Response.json({ access_token: "private-short-token" })).mockResolvedValueOnce(failure());
    const params = result(await GET(callback()));
    expect(params.get("facebook_issues")).toBe(issue);
    expect(log).toHaveBeenCalledWith("Mori Facebook connection:", { stage: issue, http_status: 400, facebook_code: 190, facebook_subcode: 463 });
    const output = JSON.stringify([log.mock.calls, audit.mock.calls, [...params]]);
    for (const secret of ["private-provider-message", "private-app-secret", "private-authorization-code", "private-short-token"]) expect(output).not.toContain(secret);
    expect(inserts()).toHaveLength(0);
  });
  it("maps a concurrent Page ownership collision to a specific issue", async () => {
    accounts = [];
    const normal = query.getMockImplementation()!;
    query.mockImplementation(async (...args) => {
      if (args[0].startsWith("insert into mori_resources")) throw Object.assign(new Error("private database detail"), { code: "23505" });
      return normal(...args);
    });
    expect((await assignPage()).status).toBe(409);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private database detail");
  });
});

it("only displays known Facebook issues and gives partial connections an honest explanation", () => {
  const notice = facebookConnectionNotice(new URLSearchParams("facebook=partial&facebook_issues=ad_accounts,untrusted-text,__proto__,ad_accounts"));
  expect(notice?.message).toContain("Available Pages can still be assigned");
  expect(notice?.message).not.toContain("untrusted-text");
  expect(notice?.message.match(/Available Pages/g)).toHaveLength(1);
  expect(notice?.tone).toBe("error");
});
