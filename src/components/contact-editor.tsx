"use client";
import { useEffect, useState } from "react";
import type { Contact } from "@/lib/types";
import { useApp } from "./context";
import { Button, Field, Select, formatDate } from "./ui";

type Usage = {model:string;calls:number;input:number|null;output:number|null;cost:number|null;unpriced:number};
type Change = { created_at:string; action:string; name:string|null; fields?:string[] };

export function ContactEditor({contact:c}:{contact:Contact}) {
  const {data, request, busy, mutate, userId, notify} = useApp();
  const [version,setVersion] = useState(c.updated_at);
  const [custom,setCustom] = useState(()=>Object.entries(c.custom_fields ?? {}));
  const [usage,setUsage] = useState<Usage[]>([]);
  const [history,setHistory] = useState<Change[]|null>(null);
  const [recipient,setRecipient] = useState("");
  const members = data.members.filter(m=>m.role==="head" ||
    (m.role!=="client" && !!c.page_id && m.assignments.includes(c.page_id)));
  const shared = c.shared_with ?? [];
  const available = members.filter(m=>m.user_id!==userId && !shared.includes(m.user_id));
  const [revision,setRevision] = useState(0);
  useEffect(()=>{
    let active=true;
    request("contact-tools?id="+c.id).then(result=>{if (active) {setHistory(result.changes);setUsage(result.usage);}})
      .catch(()=>{if (active) setHistory(null);});
    return ()=>{active=false;};
  },[request,c.id,c.updated_at,revision]);
  async function share(id:string,remove=false) {
    try {
      await mutate("POST","contact-tools",{action:"share",id:c.id,userId:id,remove});
      setRecipient("");
      setRevision(n=>n+1);
      notify(remove ? "Share removed." : "Added to your teammate’s shared contacts.");
    } catch {}
  }
  return <div className="profile-content">
    <form className="form-stack subsection" onSubmit={async event=>{
      event.preventDefault();
      const form=new FormData(event.currentTarget);
      const value=(key:string)=>String(form.get(key)??"").trim();
      const fields=custom.map(([key,v])=>[key.trim(),v.trim()]).filter(([key,v])=>key||v);
      if (fields.some(([key])=>!key) || new Set(fields.map(([k])=>k.toLowerCase())).size!==fields.length) {
        notify("Give each custom field a unique label.","error");
        return;
      }
      try {
        const result=await mutate("PATCH","contacts/"+c.id,{
          baseVersion:version,
          ...(value("name")!==c.name ? {name:value("name")} : {}),
          email:value("email")||null,phone:value("phone")||null,address:value("address")||null,
          birthday:value("birthday")||null,interests:value("interests")||null,
          assigned_to:value("owner")||null,
          tags:[...new Set(value("tags").split(",").map(t=>t.trim()).filter(Boolean))],
          custom_fields:Object.fromEntries(fields),
        });
        setVersion(result.updated_at);
        notify("Contact details saved.");
      } catch {}
    }}>
      <h3>Contact details</h3>
      <Field label="Full name" hint={c.messenger_name ? "Messenger profile · "+c.messenger_name : undefined}>
        <input name="name" maxLength={150} defaultValue={c.name} required />
      </Field>
      <div className="form-row">
        <Field label="Email"><input name="email" type="email" maxLength={254} defaultValue={c.email??""} /></Field>
        <Field label="Phone"><input name="phone" type="tel" maxLength={40} defaultValue={c.phone??""} /></Field>
      </div>
      <Field label="Address"><input name="address" maxLength={500} defaultValue={c.address??""} /></Field>
      <div className="form-row">
        <Field label="Birthday"><input type="date" name="birthday" defaultValue={c.birthday??""} /></Field>
        <Field label="Assigned to">
          <Select name="owner" defaultValue={c.assigned_to??""}>
            <option value="">Unassigned</option>
            {members.map(m=><option key={m.user_id} value={m.user_id}>{m.name}</option>)}
          </Select>
        </Field>
      </div>
      <Field label="Tags" hint="Separate tags with commas."><input name="tags" defaultValue={c.tags?.join(", ")} /></Field>
      <Field label="Interests"><textarea rows={2} name="interests" maxLength={1000} defaultValue={c.interests??""} /></Field>
      {custom.map(([key,v],i)=><div key={i} className="form-row">
        <Field label="Custom field"><input maxLength={80} value={key} onChange={e=>setCustom(custom.map((f,j)=>j===i?[e.target.value,v]:f))} /></Field>
        <Field label="Value"><input maxLength={500} value={v} onChange={e=>setCustom(custom.map((f,j)=>j===i?[key,e.target.value]:f))} /></Field>
        <Button type="button" onClick={()=>setCustom(custom.filter((_,j)=>j!==i))}>Remove</Button>
      </div>)}
      <div className="form-actions">
        <Button type="button" disabled={custom.length>=25} onClick={()=>setCustom([...custom,["",""]])}>Add field</Button>
        <Button type="submit" disabled={busy} variant="primary">Save details</Button>
      </div>
    </form>
    <aside className="profile-aside">
      <div className="profile-aside-card form-stack">
        <h3>Share with the team</h3>
        <p>Only teammates who already have access to this client and Page can receive this contact.</p>
        {available.length>0 && <>
          <Select value={recipient} aria-label="Choose teammate" onChange={e=>setRecipient(e.target.value)}>
            <option value="">Choose teammate</option>
            {available.map(m=><option key={m.user_id} value={m.user_id}>{m.name}</option>)}
          </Select>
          <Button disabled={busy||!recipient} onClick={()=>void share(recipient)}>Share contact</Button>
        </>}
        {members.filter(m=>shared.includes(m.user_id)).map(m=><div key={m.user_id}>{m.name}
          {(data.tenant.role==="head" || m.user_id===userId || c.shared_by_me?.includes(m.user_id)) &&
            <Button variant="ghost" disabled={busy} onClick={()=>void share(m.user_id,true)}>Remove</Button>}
        </div>)}
      </div>
      {!!usage.length && <div className="profile-aside-card"><h3>Conversation usage</h3>
        {usage.map(u=><p key={u.model}><strong>{u.model}</strong> · {u.calls} calls<br />
          {u.input?.toLocaleString()??"—"} in · {u.output?.toLocaleString()??"—"} out
          {u.cost!==null && <><br />USD {u.cost.toFixed(6)}</>}
          {!!u.unpriced && <> · {u.unpriced} unpriced</>}</p>)}
      </div>}
      <div className="profile-aside-card">
        <h3>Recent activity</h3>
        {!history?.length && <p>No activity to show.</p>}
        {history?.map((entry,i)=><p key={i}><strong>{entry.name || "Mori"}</strong> · {entry.action.replace("contact.","")}<br />
          {entry.fields?.filter(v=>typeof v==="string").join(", ")}<br />
          {formatDate(entry.created_at,data.tenant.timezone,"MMM d, yyyy · h:mm a")}</p>)}
      </div>
    </aside>
  </div>;
}
