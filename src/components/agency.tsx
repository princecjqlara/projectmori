"use client";
import { useEffect, useState, useRef, type FormEvent } from "react";
import { ArrowRight, Plus, UserPlus } from "lucide-react";
import { DateTime } from "luxon";
import {
  canManageEmployee, estimatedMargin, roleLabels, subscriptionStatus, type AgencyView,
} from "@/lib/agency";
import type { Role } from "@/lib/types";
import { Badge, Button, Field, Select } from "./ui";
import { OnboardingEditor } from "./onboarding-editor";
import s from "./agency.module.css";

type Props = {
  tenantId: string;
  role: Role | null;
  request: (path:string, options?:RequestInit)=>Promise<unknown>;
  onSelect: (id:string)=>void;
  navigate: (page:string)=>void;
};
type Current = NonNullable<AgencyView["current"]>;
type Submit = (body:Record<string,unknown>)=>Promise<boolean>;
const money=(minor:number,currency:string)=> (minor/100).toLocaleString("en-PH",{style:"currency",currency});
const today=(zone:string)=>DateTime.now().setZone(zone).toISODate()!;
const day=(value:string,zone:string)=> DateTime.fromISO(value,{zone}).toLocaleString(DateTime.DATE_MED);
const form=(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();return new FormData(e.currentTarget);};
const amount=(value:FormDataEntryValue|null)=>Math.round((Number(value)+Number.EPSILON)*100);
const planName=(item:AgencyView["leads"][number])=>item.archived_at ? "Archived" :
  item.subscription && item.subscription.state!=="pending" ? subscriptionStatus(item.subscription) : item.phase;

export function Agency(props:Props) {
  return <AgencyPanel key={props.tenantId} {...props}/>;
}

function AgencyPanel({tenantId,role,request,onSelect,navigate}:Props) {
  const [data,setData]=useState<AgencyView|null>(null);
  const [tab,setTab]=useState(role==="client"?"Onboarding":"Clients");
  const [refresh,setRefresh]=useState(0);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [message,setMessage]=useState("");
  const [search,setSearch]=useState("");
  useEffect(()=>{
    let active=true;
    request("agency").then(v=>{if(active)setData(v as AgencyView);})
      .catch(e=>{if(active){setData(null);setError(e.message);}});
    return ()=>{active=false;};
  },[request,refresh]);

  const creation=useRef<{name:unknown;id:string}|null>(null);
  const submit:Submit=async body=>{
    if(busy)return false;
    setBusy(true);setError("");setMessage("");
    try {
      const result=await request("agency",{method:"POST",body:JSON.stringify(body)}) as {id?:string;invited?:boolean};
      if(result.id){onSelect(result.id);return true;}
      if(body.action==="archive" && body.archived && body.id===tenantId) onSelect("");
      setMessage(result.invited?"Invitation sent.":result.invited===false?"Access granted to the existing login.":"Saved.");
      setRefresh(r=>r+1);
      return true;
    } catch(e) {
      setError(e instanceof Error?e.message:"Could not save changes.");
      return false;
    } finally {setBusy(false);}
  };
  const employee=data?.employee;
  const client=data?.current;
  const leads=data?.leads??[];
  const tabs=[
    ...(employee?["Clients"]:[]),...(client?["Onboarding","Plan & usage"]:[]),
    ...(employee && employee.role!=="member"?["Team access"]:[]),
  ];
  const selected=tabs.includes(tab)?tab:tabs[0];
  const visible=leads.filter(item=>[item.name,item.representative,item.email,item.phone,planName(item)]
    .join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  const revenue=leads.reduce((totals,item)=>{
    const sub=item.subscription;
    if(sub && planName(item)==="active") totals[sub.currency]=(totals[sub.currency]??0)+sub.amount_minor;
    return totals;
  },{} as Record<string,number>);
  return <div className={s.main}>
    {error && <div role="alert" className={s.alert}>{error} <Button variant="ghost" onClick={()=>{setError("");setRefresh(r=>r+1);}}>Refresh</Button></div>}
    {message && <div role="status" className={s.note}>{message}</div>}
    {!data && !error && <p>Loading client records…</p>}
    {data && !employee && !client && <div className={s.box}>An invitation is required. Ask your team to assign your login to a business.</div>}
    {data && !!tabs.length && <>
      <div className={s.bar}>
        <div><span className="eyebrow">{employee?roleLabels[employee.role]:"Client portal"}</span>
          <h2>{client?.name??"Client accounts"}</h2></div>
        <div className={s.row}>
          {employee && <Button onClick={()=>navigate("pages")}>Facebook Pages</Button>}
          {client && <Button variant="primary" onClick={()=>navigate("studio")}>Bot studio <ArrowRight size={15}/></Button>}
        </div>
      </div>
      <nav className={"tabs "+s.tabs} aria-label="Client account">
        {tabs.map(t=><button className={t===selected?"active":""} aria-current={t===selected?"page":undefined} key={t}
          onClick={()=>{setTab(t);setError("");setMessage("");}}>{t}</button>)}
      </nav>
      <fieldset disabled={busy} className={s.body}>
        {selected==="Clients" && employee && <>
          <div className={s.stats}>
            <Stat name="Open accounts" value={leads.filter(l=>!l.archived_at).length}/>
            <Stat name="Ready for review" value={leads.filter(l=>l.phase==="For review" && !l.archived_at).length}/>
            <Stat name="Renew in 7 days" value={leads.filter(l=>l.subscription && !l.archived_at && ["active","trial"].includes(planName(l))
              && DateTime.fromISO(l.subscription.period_end).diffNow("days").days<=7).length}/>
            {employee.role!=="member" && <Stat name="Monthly recurring revenue" value={Object.entries(revenue).map(([c,n])=>money(n,c)).join(" · ")||"—"}/>}
          </div>
          <section className={s.box}>
            <div className={s.bar}>
              <h3>Clients & leads</h3>
              <form className={s.row} onSubmit={e=>{
                const name=form(e).get("name");
                if(creation.current?.name!==name) creation.current={name,id:crypto.randomUUID()};
                void submit({action:"create",name,operation:creation.current!.id}).then(ok=>{if(ok)creation.current=null;});
              }}>
                <input name="name" placeholder="Business name" aria-label="New business name" required minLength={2} maxLength={100}/>
                <Button variant="primary"><Plus size={15}/> Create client</Button>
              </form>
            </div>
            <input aria-label="Search clients" placeholder="Search by name, contact or status" value={search} onChange={e=>setSearch(e.target.value)}/>
            {!visible.length && <p>{search?"No matching clients.":"Create a client account to prepare a bot and invite the business."}</p>}
            {visible.map(item=><div key={item.id} className={s.line}>
              <div><strong>{item.name}</strong><p>{[item.representative,item.email,item.phone].filter(Boolean).join(" · ")||"Awaiting business details"}</p></div>
              <div className={s.row}>
                <Badge tone={planName(item)==="active"?"green":"sand"}>{planName(item)}</Badge>
                {!item.archived_at && <Button onClick={()=>item.id===tenantId?setTab("Onboarding"):onSelect(item.id)}>
                  {item.id===tenantId?"Review onboarding":"Open"} <ArrowRight size={14}/></Button>}
                {employee.role!=="member" && <Button variant="ghost" onClick={()=>{
                  if(window.confirm(item.archived_at?"Restore this client and their access?":"Archive this client? This will suspend access and automated replies."))
                    void submit({action:"archive",id:item.id,archived:!item.archived_at});
                }}>{item.archived_at?"Restore":"Archive"}</Button>}
              </div>
            </div>)}
          </section>
        </>}
        {selected==="Onboarding" && client && <>
          {employee && <section className={s.box}>
            <h3>Invite a client representative</h3>
            <p>They can prepare the bot, review usage and turn their bots on or off. Only employees can connect Facebook.</p>
            <Invite data={data} submit={submit} client/>
            {client.members.filter(m=>m.role==="client").map(m=><p key={m.user_id}>{m.name} · {m.email} <Button variant="ghost" onClick={()=>{
              if(window.confirm("Revoke this client login?"))void submit({action:"removeClient",userId:m.user_id});
            }}>Revoke login</Button></p>)}
          </section>}
          <OnboardingEditor key={client.revision} client={client} submit={submit}/>
        </>}
        {selected==="Plan & usage" && client && <Plan client={client} submit={submit}/>}
        {selected==="Team access" && employee && <>
          <section className={s.box}><h3>Invite an employee</h3>
            <p>Employees need a separate assignment to open a client account.</p>
            <Invite data={data} submit={submit}/>
          </section>
          <section className={s.box}>
            <h3>{client?"Manage access to "+client.name:"Team"}</h3>
            {!client && <p>Open a client account to grant Page access.</p>}
            {data.employees.filter(e=>canManageEmployee(employee,e)).map(e=>{
              const member=client?.members.find(m=>m.user_id===e.user_id);
              return <div key={e.user_id} className={s.line}>
                <div><strong>{e.name}</strong><p>{roleLabels[e.role]} · {e.email}</p>
                  {e.leader_id && <p>Reports to {data.employees.find(p=>p.user_id===e.leader_id)?.name??employee.name}</p>}</div>
                {employee.role==="head" && <Button variant="ghost" onClick={()=>{
                  if(window.confirm(e.suspended_at?"Restore employee access to the team? Assign clients separately.":"Suspend this employee and revoke access to all clients?"))
                    void submit({action:"suspend",userId:e.user_id,suspended:!e.suspended_at});
                }}>{e.suspended_at?"Restore employee":"Suspend employee"}</Button>}
                {client && !e.suspended_at && <form className={s.row} key={member?.assignments.join(",")??"new"} onSubmit={ev=>{
                  const fd=form(ev);void submit({action:"assign",userId:e.user_id,resources:fd.getAll("resource"),revoke:false});
                }}>
                  {client.resources.map(r=><label key={r.id}><input type="checkbox" name="resource" value={r.id}
                    defaultChecked={member?.assignments.includes(r.id)}/> {r.name}</label>)}
                  <Button>{member?"Save access":"Grant access"}</Button>
                  {member && <Button type="button" variant="ghost" onClick={()=>{
                    if(window.confirm("Remove access to this client?"))void submit({action:"assign",userId:e.user_id,resources:[],revoke:true});
                  }}>Revoke</Button>}
                </form>}
              </div>;
            })}
          </section>
        </>}
      </fieldset>
    </>}
  </div>;
}

function Invite({data,submit,client=false}:{data:AgencyView;submit:Submit;client?:boolean}){
  const [role,setRole]=useState("member");
  return <form className={s.row} onSubmit={e=>{
    const el=e.currentTarget, fd=form(e);
    void submit({name:fd.get("name"),email:fd.get("email"),...(client?{action:"invite"}:
      {action:"employee",role,leaderId:fd.get("leader")||null})}).then(saved=>{if(saved)el.reset();});
  }}>
    <input name="name" required minLength={2} maxLength={100} placeholder="Full name" aria-label="Invitee name"/>
    <input name="email" type="email" required maxLength={254} placeholder="Work email" aria-label="Invitee email"/>
    {!client && data.employee?.role==="head" && <>
      <Select aria-label="Employee role" value={role} onChange={e=>setRole(e.target.value)}>
        <option value="member">Staff</option><option value="admin">Team Leader</option>
      </Select>
      {role==="member" && <Select name="leader" aria-label="Reports to">
        <option value="">Reports to Head</option>
        {data.employees.filter(e=>e.role==="admin").map(e=><option key={e.user_id} value={e.user_id}>{e.name}</option>)}
      </Select>}
    </>}
    <Button variant="primary"><UserPlus size={15}/> Send invitation</Button>
  </form>;
}
function Stat({name,value}:{name:string;value:number|string}){
  return <div className={s.stat}><small>{name}</small><strong>{value}</strong></div>;
}

function duration(ms:number) {
  const seconds=Math.max(0,Math.floor(ms/1000));
  return Math.floor(seconds/86400)+"d "+[Math.floor(seconds/3600)%24,Math.floor(seconds/60)%60,seconds%60]
    .map(v=>String(v).padStart(2,"0")).join(":");
}
function Plan({client:c,submit}:{client:Current;submit:Submit}){
  const [now,setNow]=useState(()=>Date.now());
  useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(timer);},[]);
  const sub=c.subscription?.state==="pending"?null:c.subscription;
  const manager=["head","admin"].includes(c.role);
  const status=sub?subscriptionStatus(sub,now):"pending";
  const tokens=c.usage.reduce((n,u)=>n+(u.input??0)+(u.output??0),0);
  const costs=c.usage.filter(u=>u.cost!==null);
  const unmetered=c.usage.reduce((n,u)=>n+u.unmetered,0);
  const paid=c.payments.filter(p=>sub && p.period_start===sub.period_start && p.currency===sub.currency)
    .reduce((t,p)=>t+p.amount_minor,0);
  return <>
    <section className={s.box}>
      <div className={s.bar}><h3>{sub?.plan??"Awaiting plan setup"}</h3>
        <Badge tone={status==="active"?"green":"sand"}>{status}</Badge></div>
      {sub && <>
        <div className={s.stats}>
          <Stat name="Monthly rate" value={money(sub.amount_minor,sub.currency)}/>
          <Stat name="Since activation" value={duration(now-Date.parse(sub.started_at))}/>
          <Stat name={status==="grace"?"Grace remaining":"Time remaining"}
            value={duration(Date.parse(sub.period_end)+(status==="grace"?sub.grace_days*86400000:0)-now)}/>
          {c.role!=="member" && <Stat name="Outstanding this period" value={money(Math.max(0,sub.amount_minor-paid),sub.currency)}/>}
        </div>
        <p>Started {day(sub.started_at,c.timezone)} · Renewal {day(sub.period_end,c.timezone)} · {sub.grace_days} grace days</p>
      </>}
      {manager && <details open={!sub}><summary>Manage monthly plan</summary>
        <form className={s.grid} onSubmit={e=>{
          const fd=form(e);
          void submit({action:"plan",plan:fd.get("plan"),amount_minor:amount(fd.get("rate")),
            date:fd.get("date"),grace_days:Number(fd.get("grace")),state:fd.get("state"),
            cost_limit_usd:fd.get("costLimit")?Number(fd.get("costLimit")):null,
            allowance:fd.get("limit")?Number(fd.get("limit")):null});
        }}>
          <Field label="Plan name"><input required name="plan" minLength={2} maxLength={100} defaultValue={sub?.plan}/></Field>
          <Field label="Status"><Select name="state" defaultValue={sub?.state??"trial"}>
            {["trial","active","paused","cancelled"].map(v=><option value={v} key={v}>{v}</option>)}
          </Select></Field>
          <Field label={"Monthly price ("+c.currency+")"}><input required type="number" name="rate" min="0" max="1000000000"
            step="0.01" defaultValue={(sub?.amount_minor??0)/100}/></Field>
          <Field label="Monthly period starts"><input type="date" required name="date"
            defaultValue={sub?DateTime.fromISO(sub.period_start,{zone:c.timezone}).toISODate()!:today(c.timezone)}/></Field>
          <Field label="Grace days"><input type="number" required name="grace" min={0} max={31} defaultValue={sub?.grace_days??0}/></Field>
          <Field label="Token allowance" hint="New calls stop at the recorded limit. Blank leaves tokens uncapped.">
            <input type="number" name="limit" min="1" defaultValue={sub?.allowance??""}/>
          </Field>
          <Field label="AI spending limit (USD)" hint="Optional. Unpriced calls block further spending when a limit is set.">
            <input type="number" name="costLimit" min="0.0001" max="1000000" step="0.0001" defaultValue={sub?.cost_limit_usd??""}/>
          </Field>
          <Button variant="primary">Save monthly plan</Button>
          {sub && <Button type="button" onClick={()=>{
            if(window.confirm("Start the next monthly period on the current renewal date?"))
              void submit({action:"plan",plan:sub.plan,amount_minor:sub.amount_minor,state:"active",
                allowance:sub.allowance,cost_limit_usd:sub.cost_limit_usd,grace_days:sub.grace_days,date:DateTime.fromISO(sub.period_end,{zone:c.timezone}).toISODate()});
          }} disabled={now<Date.parse(sub.period_end)}>Renew expired period</Button>}
        </form>
      </details>}
    </section>
    <section className={s.box}>
      <div className={s.bar}><h3>Model usage</h3>
        <small>{day(c.usageStart,c.timezone)} – {day(c.usageEnd,c.timezone)}</small></div>
      <div className={s.stats}>
        <Stat name="Recorded tokens" value={c.usage.length && !c.usage.some(u=>u.input!==null || u.output!==null)?"—":tokens.toLocaleString()}/>
        {sub?.allowance && <Stat name="Monthly allowance" value={sub.allowance.toLocaleString()}/>}
        <Stat name="AI calls" value={c.usage.reduce((n,u)=>n+u.calls,0)}/>
        {c.role!=="client" && <Stat name="Recorded provider cost" value={costs.length?
          "$"+costs.reduce((n,u)=>n+u.cost!,0).toFixed(6):"—"}/>}
      </div>
      {sub?.cost_limit_usd && c.role!=="client" && <p>Monthly spending limit ${sub.cost_limit_usd}. Check provider billing for charges that have no price.</p>}
      {sub?.allowance && tokens>=sub.allowance*0.8 && <p role="alert">{tokens>=sub.allowance?"Monthly token limit reached.":"At least 80% of the token allowance has been used."}</p>}
      {sub?.allowance && <progress value={Math.min(tokens,sub.allowance)} max={sub.allowance} aria-label="Token allowance consumed"/>}
      {["member","admin"].includes(c.role) && <p>Totals cover your assigned Pages only.</p>}
      {!!unmetered && <p>{unmetered} calls have incomplete token counts. Totals include reported tokens only.</p>}
      {c.usage.length ? <div className="table-scroll"><table>
        <thead><tr><th>Day</th><th>Page</th><th>Model</th><th>Activity</th><th>Calls</th><th>Input</th><th>Output</th>
          {c.role!=="client" && <th>USD</th>}</tr></thead>
        <tbody>{c.usage.map((u,i)=><tr key={i}>
          <td>{day(u.day,c.timezone)}</td><td>{u.page}</td><td>{u.model}<p>{u.provider}</p></td><td>{u.purpose}</td><td>{u.calls}</td>
          <td>{u.input?.toLocaleString()??"—"}</td><td>{u.output?.toLocaleString()??"—"}</td>
          {c.role!=="client" && <td>{u.cost?.toFixed(6)??"—"}{u.unpriced>0 && <p>{u.unpriced} unpriced</p>}</td>}
        </tr>)}</tbody>
      </table></div>:<p>No recorded model usage for this period.</p>}
    </section>
    {c.role==="head" && sub && <Profitability client={c} paid={paid}/>}
    {c.role!=="member" && <section className={s.box}><h3>Payment history</h3>
      {sub && manager && <form className={s.row} onSubmit={e=>{
        const el=e.currentTarget,fd=form(e);
        void submit({action:"payment",amount_minor:amount(fd.get("amount")),reference:fd.get("reference")})
          .then(saved=>{if(saved)el.reset();});
      }}>
        <input required name="reference" placeholder="Payment reference" aria-label="Payment reference" maxLength={100}/>
        <input required name="amount" type="number" min="0.01" step="0.01" max="1000000000" placeholder={"Amount ("+sub.currency+")"} aria-label="Amount"/>
        <Button>Record payment</Button>
      </form>}
      {c.payments.map(p=><div key={p.reference} className={s.line}>
        <span>{day(p.paid_at,c.timezone)} · {p.reference}</span><strong>{money(p.amount_minor,p.currency)}</strong>
      </div>)}
      {!c.payments.length && <p>No payments recorded yet.</p>}
    </section>}
  </>;
}

function Profitability({client:c,paid}:{client:Current;paid:number}) {
  const [rate,setRate]=useState(c.currency==="USD"?"1":"");
  const [infra,setInfra]=useState("");
  const usd=c.usage.reduce((n,u)=>n+(u.cost??0),0);
  const missing=c.usage.reduce((n,u)=>n+u.unpriced,0);
  const ready=!!c.usage.length && !missing && Number(rate)>0 && !!infra && Number(infra)>=0;
  return <section className={s.box}>
    <h3>Client profitability</h3>
    <p>Estimate for this billing period using payments received, recorded provider costs and your infrastructure allocation.
      Inputs apply to this preview only.</p>
    <div className={s.grid}>
      <Field label={"Exchange rate ("+c.currency+" per USD)"}>
        <input type="number" min="0.000001" step="any" value={rate} readOnly={c.currency==="USD"} onChange={e=>setRate(e.target.value)}/>
      </Field>
      <Field label={"Infrastructure costs ("+c.currency+")"}>
        <input type="number" min="0" step="0.01" value={infra} onChange={e=>setInfra(e.target.value)}/>
      </Field>
    </div>
    <div className={s.stats}>
      <Stat name="Payments received" value={money(paid,c.currency)}/>
      <Stat name="Estimated profit" value={ready?money(estimatedMargin(paid,usd,Number(rate),Number(infra))*100,c.currency):"—"}/>
    </div>
    {(!c.usage.length || !!missing) && <p>Profit is unavailable until provider costs are recorded for all calls.</p>}
  </section>;
}
