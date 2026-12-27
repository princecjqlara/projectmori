import {describe,expect,it} from "vitest";
import {canInviteEmployee,canManageEmployee,estimatedMargin,monthlyPeriod,onboardingSchema,subscriptionStatus,type Subscription} from "@/lib/agency";
import type { Employee } from "@/server/agency-access";

const head:Employee={org_id:"org",user_id:"h",name:"Owner",email:"h@example.test",role:"head",leader_id:null};
const leader:Employee={...head,user_id:"l",role:"admin"};
const staff:Employee={...head,user_id:"s",role:"member",leader_id:"l"};

describe("team access",()=>{
  it("only grants leader access to their own staff",()=>{
    expect(canManageEmployee(leader,staff)).toBe(true);
    expect(canManageEmployee(leader,{...staff,leader_id:"other"})).toBe(false);
    expect(canManageEmployee(leader,head)).toBe(false);
    expect(canManageEmployee(staff,staff)).toBe(false);
    expect(canManageEmployee(head,{...staff,org_id:"elsewhere"})).toBe(false);
    expect(canManageEmployee(head,leader)).toBe(true);
    expect(canInviteEmployee(head,"head")).toBe(false);
    expect(canInviteEmployee(leader,"admin")).toBe(false);
    expect(canInviteEmployee(staff,"member")).toBe(false);
    expect(canInviteEmployee(leader,"member")).toBe(true);
  });
  it("saves drafts without granting approval or accepting authority fields",()=>{
    expect(onboardingSchema.parse({profile:{approved:true}}).profile.approved).toBe(false);
    expect(onboardingSchema.safeParse({profile:{},role:"head"}).success).toBe(false);
  });
});
describe("monthly subscriptions",()=>{
  it("applies the supplied USD rate and local expenses to collected minor units",()=>{
    expect(estimatedMargin(100000,2,58,100)).toBe(784);
  });
  const period=monthlyPeriod("2028-01-31","Asia/Manila");
  const plan:Subscription={plan:"Starter",currency:"PHP",amount_minor:5000,state:"active",allowance:null,
    started_at:period.start,period_start:period.start,period_end:period.end,grace_days:1};
  it("observes Manila midnight at a leap month boundary",()=>{
    expect(period.start).toBe("2028-01-30T16:00:00.000Z");
    expect(period.end).toBe("2028-02-28T16:00:00.000Z");
  });
  it("computes each state at the exact period boundaries",()=>{
    const start=Date.parse(period.start),end=Date.parse(period.end);
    expect(subscriptionStatus(plan,start-1)).toBe("scheduled");
    expect(subscriptionStatus(plan,start)).toBe("active");
    expect(subscriptionStatus({...plan,state:"paused"},start)).toBe("paused");
    expect(subscriptionStatus(plan,end)).toBe("grace");
    expect(subscriptionStatus(plan,end+86400000)).toBe("expired");
  });
});
