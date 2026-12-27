import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzePost, configurePage, exportedPosts, greeting, studioSchema } from "../src/lib/bot-studio";
import type { Tenant } from "../src/lib/types";
import { usageFields } from "../src/server/ai-usage";
import { answerKnowledge } from "../src/server/knowledge";
import { readScreenshot } from "../src/server/studio-image";

const tenant = {id:"tenant", currency:"PHP", bot_enabled:true,
  business_profile:{approved:true,description:"Shared catalog"}} as Tenant;
const base = studioSchema.parse({name:"Mori",fields:[],followups:[],
  autofill:true,documents:[],answers:[{question:"How much?",answer:"₱50"}]});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});

describe("Page bots",()=>{
  it("refuses to run from an absent publication even with a tenant-wide switch",()=>{
    expect(configurePage(tenant,null,true)).toMatchObject({
      bot_enabled:false,autofill_enabled:false,business_profile:null,intake_fields:[],followup_templates:[],
    });
    expect(configurePage(tenant,base,false).autofill_enabled).toBe(false);
    expect(configurePage(tenant,base,true).bot_enabled).toBe(true);
  });
  it("uses only the selected Page's approved library and scoped documents",async()=>{
    vi.stubEnv("OPENROUTER_API_KEY","");vi.stubEnv("JEV_API_KEY","");vi.stubEnv("EMBEDDING_API_KEY","");
    const query = vi.fn().mockResolvedValue({rows:[]});
    const page=configurePage(tenant,base,true);
    expect((await answerKnowledge({query},tenant.id,"How much?",page)).answer).toBe("₱50");
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("from mori_faqs"),["tenant",[]]);
    const other = configurePage(tenant,{...base,answers:[],documents:["8a5d017c-1404-48cd-9e2f-f734a004286b"]},true);
    expect((await answerKnowledge({query},tenant.id,"How much?",other)).answer).toBeNull();
    expect(query).toHaveBeenCalledWith(expect.stringContaining("d.id=any($3)"),
      ["tenant","How much?",other.studio?.documents]);
  });
  it("uses the selected greeting and prevents arbitrary media injection",()=>{
    expect(greeting({...base,greeting:"Welcome!"})).toBe("Welcome!");
    expect(greeting({...base,tone:"friendly",language:"Taglish"})).toContain("Kumusta");
    expect(studioSchema.safeParse({...base,answers:[{...base.answers[0],media_url:"https://example.test"}]}).success).toBe(false);
  });
  it("summarizes Facebook export captions and ignores posts without text",()=>{
    const posts=exportedPosts(JSON.stringify([{timestamp:1700000000,data:[{post:"Promo ₱199 until Friday"}]},{}]));
    expect(posts).toHaveLength(1);
    expect(analyzePost(posts[0])).toMatchObject({category:"Promotion",promotion:true,prices:["₱199"]});
    expect(analyzePost(exportedPosts('{"data":[{"message":"We ship nationwide"}]}')[0]).category).toBe("Delivery");
  });
  it("does not send remote URLs as screenshots",async()=>{
    vi.stubEnv("MORI_VISION_MODEL","example/vision");vi.stubEnv("OPENROUTER_API_KEY","fake");
    const fetcher=vi.fn();vi.stubGlobal("fetch",fetcher);
    await expect(readScreenshot("tenant","page","https://example.test/")).rejects.toThrow("PNG or JPEG");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("retains fractional credits and distinguishes missing cost from free calls",()=>{
    expect(usageFields({id:"call",model:"actual",usage:{input_tokens:200,output_tokens:3,cost:0.00001}}))
      .toEqual({id:"call",model:"actual",input:200,output:3,cost:0.00001});
    expect(usageFields({usage:{prompt_tokens:10,cost:0}})).toMatchObject({input:10,output:null,cost:0});
    expect(usageFields({usage:{input_tokens:-1}})).toMatchObject({input:null,output:null,cost:null});
  });
});
