import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "../src/app/api/studio/route";
import { defaultDraft } from "../src/lib/bot-studio";
import type { Tenant } from "../src/lib/types";

const mocks = vi.hoisted(()=>({
  access:vi.fn(), privateQuery:vi.fn(), plan:vi.fn(), role:"client",
}));
vi.mock("../src/server/db",()=>({
  currentPool:()=>({query:mocks.privateQuery}),
  transaction:(fn:(db:{query:typeof mocks.privateQuery})=>unknown)=>fn({query:mocks.privateQuery}),
}));
vi.mock("../src/server/subscriptions",()=>({botSubscriptionActive:mocks.plan}));
vi.mock("../src/server/auth",async()=>({
  ...await vi.importActual("../src/server/auth"),
  withTenant:(_req:Request,fn:(ctx:unknown)=>unknown)=>fn({
    db:{query:mocks.access},role:mocks.role,userId:"actor",tenant:{id:"tenant"},
  }),
}));

const config = defaultDraft({intake_fields:[],followup_templates:[]} as unknown as Tenant,"Page");
function action(body:Record<string,unknown>) {
  return POST(new Request("https://example.test/api/studio",{
    method:"POST",body:JSON.stringify({page:"345",...body}),
  }));
}
beforeEach(()=>{
  mocks.role="client";
  mocks.access.mockReset().mockResolvedValue({rows:[{name:"Page"}]});
  mocks.privateQuery.mockReset().mockResolvedValue({rows:[{revision:1,live:null}],rowCount:1});
  mocks.plan.mockReset().mockResolvedValue(true);
});
it("rejects unauthorized Page selection before any private read",async()=>{
  mocks.role="member";
  mocks.access.mockResolvedValue({rows:[]});
  expect((await action({action:"import"})).status).toBe(403);
  expect(mocks.privateQuery).not.toHaveBeenCalled();
});
it("prevents clients from publishing or importing captions",async()=>{
  expect((await action({action:"publish",revision:1,config})).status).toBe(403);
  expect((await action({action:"import"})).status).toBe(403);
  expect(mocks.privateQuery).not.toHaveBeenCalled();
});
it("cannot use a preview request to start an unpublished bot",async()=>{
  expect((await action({action:"preview",question:"Hello",config})).status).toBe(409);
  expect((await action({action:"toggle",revision:1,enabled:true})).status).toBe(409);
});
it("refuses an expired subscription or a stale draft revision",async()=>{
  mocks.plan.mockResolvedValue(false);
  expect((await action({action:"toggle",revision:1,enabled:true})).status).toBe(409);
  expect(mocks.privateQuery).not.toHaveBeenCalled();
  mocks.role="admin";
  expect((await action({action:"publish",revision:0,config})).status).toBe(409);
  expect(mocks.privateQuery.mock.calls.every(([query])=>query.trim().startsWith("select"))).toBe(true);
});
