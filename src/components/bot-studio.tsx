"use client";
import { useEffect, useRef, useState } from "react";
import { Bot, CirclePause, Play, History, Send, Trash2, Plus } from "lucide-react";
import type { Onboarding } from "@/lib/agency";
import { analyzePost, exportedPosts, greeting, importOnboarding, studioSchema, type BotConfig, type Post } from "@/lib/bot-studio";
import { businessAnswers } from "@/lib/business";
import { useApp } from "./context";
import { Field, Select, Button, Badge, Empty, IconButton } from "./ui";
import s from "./bot-studio.module.css";

type Studio = {
  enabled:boolean; version:number; activePlan:boolean; revision:number; vision?:boolean;
  config?:BotConfig; versions?:{version:number;created_at:string}[]; onboarding?:Onboarding;
};
const tabs = ["Personality","Intake","Answers","Facebook posts","Follow-ups","History"] as const;
type Tab = typeof tabs[number];

export function BotStudio() {
  const {data} = useApp();
  const pages = data.resources.filter(r => r.type==="page" && r.status==="connected");
  const [selected,setSelected] = useState("");
  const page = pages.find(p => p.id === selected) ?? pages[0];
  if (!page) return <Empty title="No connected Pages yet"
    description={data.tenant.role==="client" ? "Complete your business profile while your team connects a Page." : "Connect a Facebook Page and assign it to this business to prepare a bot."}/>;
  return <div className={s.studio}>
    <div className={s.row}>
      <div><span className="eyebrow">Bot studio</span><h2>{page.name}</h2></div>
      <Field label="Connected Page"><Select value={page.id} onChange={e=>setSelected(e.target.value)}>
        {pages.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
      </Select></Field>
    </div>
    <Editor key={data.tenant.id+":"+page.id+":"+data.tenant.role} page={page.id}/>
  </div>;
}
function Editor({page}:{page:string}) {
  const {request,notify,data} = useApp();
  const [bot,setBot] = useState<Studio>();
  const [error,setError] = useState("");
  const [tab,setTab] = useState<Tab>("Personality");
  const [question,setQuestion] = useState("");
  const [reply,setReply] = useState("");
  const [busy,setBusy] = useState(false);
  const [dirty,setDirty] = useState(false);
  const [posts,setPosts] = useState<Post[]>([]);
  const [local,setLocal] = useState<Post[]>([]);
  const [more,setMore] = useState(true);
  const [progress,setProgress] = useState("");
  const [reload,setReload] = useState(0);
  const stop = useRef(false);
  const client = data.tenant.role === "client";
  const sources = data.resources.filter(r=>r.id!==page && r.type==="page" && r.status==="connected");

  useEffect(()=>{
    let active = true;
    request("studio?page="+encodeURIComponent(page)).then((value:Studio)=>{
      if (active) {setBot(value); setError(""); setDirty(false);}
    }).catch((e:Error)=>{ if (active) setError(e.message); });
    return ()=>{active=false;stop.current=true;};
  },[page,request,reload]);
  const config = bot?.config;
  const combined = [...local,...posts];
  const suggestions = combined.map(analyzePost);
  const groups = new Map<string,Set<string>>();
  for (const hint of suggestions) {
    if (!hint.prices.length) continue;
    const values=groups.get(hint.question) ?? new Set<string>();
    values.add(hint.prices.join());
    groups.set(hint.question,values);
  }
  function update(changes:Partial<BotConfig>) {
    if (!bot || !config) return;
    setBot({...bot,config:{...config,...changes}});
    setDirty(true);
  }
  async function copyDraft(source:string) {
    if (!source || !window.confirm("Replace the current draft with a copy from this Page? Review all answers before publishing.")) return;
    setBusy(true);
    setError("");
    try {
      const other:Studio = await request("studio?page="+encodeURIComponent(source));
      if (!other.config) throw new Error("This source is unavailable.");
      update(other.config);
    } catch(e) {setError(e instanceof Error ? e.message : "Could not load the other draft.");}
    finally {setBusy(false);}
  }
  function post(body:Record<string,unknown>) {
    return request("studio",{method:"POST",body:JSON.stringify({...body,page})});
  }
  async function loadPosts(offset:number) {
    const result = await post({action:"posts",offset});
    setMore(result.more);
    setPosts(existing=>offset ? [...existing,...result.posts] : result.posts);
  }
  async function addFile(file?:File) {
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      if (file.name.toLowerCase().endsWith(".json")) {
        if (file.size>5000000) throw new Error("Split JSON exports into files under 5 MB.");
        let rows:Post[];
        try {rows=exportedPosts(await file.text());}
        catch {throw new Error("Use a Facebook post JSON export with at most 1,000 posts.");}
        if (!rows.length) throw new Error("This export contains no post captions.");
        setLocal(rows);
      } else {
        if (file.size>1000000) throw new Error("Choose a screenshot of 1 MB or less.");
        if (!window.confirm("Send this screenshot to the configured OpenRouter vision model for transcription? AI charges may apply.")) return;
        const image = await new Promise<string>((resolve,reject)=>{
          const reader = new FileReader();
          reader.onload=()=>resolve(String(reader.result));
          reader.onerror=()=>reject(new Error("Unable to read this screenshot."));
          reader.readAsDataURL(file);
        });
        const {message} = await post({action:"screenshot",image});
        setLocal(rows=>[{post_id:"screenshot-"+Date.now(),message,posted_at:null,permalink:null},...rows]);
      }
    } catch(e) {setError(e instanceof Error ? e.message : "Unable to open this file.");}
    finally {setBusy(false);}
  }
  async function action(type:string,version?:number) {
    if (!bot || busy) return;
    setBusy(true);
    setError("");
    try {
      if (type==="posts") return await loadPosts(posts.length);
      if (type==="import") {
        let cursor:string|undefined, total=0, skipped=0;
        stop.current=false;
        do {
          const result = await post({action:"import",after:cursor});
          total+=result.imported;
          skipped+=result.skipped;
          cursor=result.cursor;
          setProgress(total+" text posts imported · "+skipped+" without captions skipped");
        } while (cursor && !stop.current);
        return await loadPosts(0);
      }
      if (!client && ["publish","save","preview"].includes(type)) {
        const validation = studioSchema.safeParse(config);
        if (!validation.success) {
          const issue=validation.error.issues[0];
          throw new Error(issue.path.join(" › ")+" — "+issue.message);
        }
      }
      if (type==="preview") {
        const preview = await post({action:type,config,question});
        return setReply(preview.answer);
      }
      if (type==="publish" && !window.confirm("Publish these approved answers and settings to this Page?")) return;
      if (type==="restore" && !window.confirm("Replace this draft with the selected version? The live bot will stay unchanged.")) return;
      const result:Studio = await post({action:type,revision:bot.revision,
        ...(type==="toggle" ? {enabled:!bot.enabled} : type==="restore" ? {version} : {config})});
      setBot(type==="toggle" && dirty ? {...result,config} : result);
      if (type!=="toggle") setDirty(false);
      notify(type==="publish" ? "Bot published." : type==="toggle" ? (result.enabled ? "Bot started." : "Bot paused.") :
        type==="restore" ? "Version restored to draft." : "Draft saved.");
    } catch (e) {setError(e instanceof Error ? e.message : "Please try again.");}
    finally {setBusy(false);}
  }
  function applyAnswers(items:BotConfig["answers"]) {
    if (!config) return;
    const added=items.filter(a=>!config.answers.some(b=>a.question===b.question && a.answer===b.answer));
    update({answers:[...added,...config.answers]});
    setTab("Answers");
  }
  const live = bot?.enabled && bot.activePlan;
  return <>
    {error && <div className={s.row} role="alert"><p className="form-error">{error}</p>
      <Button onClick={()=>setReload(v=>v+1)}>Reload saved draft</Button></div>}
    {!bot ? !error && <p>Loading bot…</p> : <>
      <div className={s.status}>
        <Bot size={24}/><strong>{live ? "Active" : bot.version ? "Paused" : "Awaiting publication"}</strong>
        {bot.version>0 && <span>Version {bot.version}</span>}
        {!bot.activePlan && <span>Subscription inactive</span>}
        <Button disabled={busy || !bot.enabled && (!bot.version || !bot.activePlan)} onClick={()=>action("toggle")}>
          {bot.enabled ? <CirclePause size={16}/> : <Play size={16}/>}{bot.enabled?"Pause bot":"Start bot"}
        </Button>
      </div>
      <div className={!client ? s.grid : ""}>
        {config && !client && <section className={s.card}>
          <div className={s.tabs}>{tabs.map(t=><button key={t} aria-pressed={tab===t}
            onClick={()=>{setTab(t);if (t==="Facebook posts" && !posts.length) void action("posts");}}>{t}</button>)}</div>
          <fieldset className={s.stack} disabled={busy}>
            {tab==="Personality" && <>
              {sources.length>0 && <Field label="Copy another Page's draft">
                <Select value="" onChange={e=>void copyDraft(e.target.value)}>
                  <option value="">Choose a Page from this business</option>
                  {sources.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}
                </Select>
              </Field>}
              {bot.onboarding && <Button onClick={()=>{
                if (window.confirm("Copy the client's onboarding preferences and business answers into this draft? Review them before publishing."))
                  update(importOnboarding(config,bot.onboarding!,data.tenant.currency));
              }}>Import from onboarding</Button>}
              <Field label="Assistant name"><input maxLength={255} value={config.name} onChange={e=>update({name:e.target.value})}/></Field>
              <div className={s.pair}>
                <Field label="Greeting language"><input placeholder="English, Filipino, Taglish" value={config.language} onChange={e=>update({language:e.target.value})}/></Field>
                <Field label="Tone"><input placeholder="Formal or friendly" value={config.tone} onChange={e=>update({tone:e.target.value})}/></Field>
              </div>
              <Field label="Custom greeting" hint="Leave blank for an automatic greeting. Write approved answers in the language you want customers to receive.">
                <textarea value={config.greeting} placeholder={greeting(config)} onChange={e=>update({greeting:e.target.value})}/>
              </Field>
              <Field label="Message when a human takes over"><textarea value={config.handoff} onChange={e=>update({handoff:e.target.value})}/></Field>
              <label><input type="checkbox" checked={config.autofill} onChange={e=>update({autofill:e.target.checked})}/> Extract missing details from customer messages</label>
            </>}
            {tab==="Intake" && <>
              <p>Required questions are collected in order before product answers. Changing a key starts a new field for existing customers.</p>
              <Button onClick={()=>update({fields:data.tenant.intake_fields})}>Copy client defaults</Button>
              {config.fields.map((field,i)=>{
                const change=(values:Partial<typeof field>)=>update({fields:config.fields.map((f,n)=>n===i?{...f,...values}:f)});
                return <div className={s.block} key={i}>
                  <div className={s.row}><b>Question {i+1}</b><IconButton label="Remove question" onClick={()=>update({fields:config.fields.filter((_,n)=>n!==i)})}><Trash2 size={16}/></IconButton></div>
                  <Field label="Prompt"><input value={field.label} onChange={e=>change({label:e.target.value})}/></Field>
                  <div className={s.pair}>
                    <Field label="Field key"><input value={field.key} onChange={e=>change({key:e.target.value})}/></Field>
                    <Field label="Type"><Select value={field.type} onChange={e=>change({type:e.target.value as typeof field.type,options:undefined,qualify:undefined})}>
                      {["text","email","phone","number","choice"].map(t=><option key={t}>{t}</option>)}
                    </Select></Field>
                  </div>
                  {field.type==="choice" && <>
                    <Field label="Options, one per line"><textarea value={field.options?.join("\n")??""} onChange={e=>change({options:e.target.value.split("\n")})}/></Field>
                    <Field label="Qualifying options, one per line"><textarea value={field.qualify?.join("\n")??""} onChange={e=>change({qualify:e.target.value ? e.target.value.split("\n"):[]})}/></Field>
                  </>}
                  <label><input type="checkbox" checked={field.required} onChange={e=>change({required:e.target.checked})}/> Required</label>
                </div>;
              })}
              <Button disabled={config.fields.length>=20} onClick={()=>update({fields:[...config.fields,{key:"question_"+(config.fields.length+1),type:"text",label:"",required:true}]})}><Plus size={16}/>Add question</Button>
            </>}
            {tab==="Answers" && <>
              <p>Published answers are copied to this Page. Select documents to include in its search.</p>
              <div className={s.row}>
                <Button onClick={()=>applyAnswers([{question:"",answer:""}])}>Add answer</Button>
                <Button onClick={()=>applyAnswers(data.faqs.filter(f=>f.active).map(f=>({question:f.question,answer:f.answer,faqId:f.id})))}>Copy active FAQs</Button>
                {data.tenant.business_profile && <Button onClick={()=>{update({profile:null,answers:[...businessAnswers(data.tenant.business_profile!,data.tenant.currency),...config.answers]});}}>Copy business profile</Button>}
              </div>
              {config.profile?.approved && <div><Badge>Business profile included</Badge> <Button onClick={()=>update({profile:null})}>Remove</Button></div>}
              {data.documents.filter(d=>d.status==="ready").map(d=><label key={d.id}>
                <input type="checkbox" checked={config.documents.includes(d.id)} onChange={e=>update({documents:e.target.checked?[...config.documents,d.id]:config.documents.filter(id=>id!==d.id)})}/> {d.name}
              </label>)}
              {config.answers.map((a,i)=><div key={i} className={s.block}>
                <div className={s.row}><b>Answer {i+1}</b><IconButton label="Remove answer" onClick={()=>update({answers:config.answers.filter((_,n)=>n!==i)})}><Trash2 size={16}/></IconButton></div>
                {a.source && <small>Source · {a.source} {a.posted?.slice(0,10)}</small>}
                <Field label="Question"><input value={a.question} onChange={e=>update({answers:config.answers.map((row,n)=>n===i?{...row,question:e.target.value}:row)})}/></Field>
                <Field label="Approved reply"><textarea value={a.answer} onChange={e=>update({answers:config.answers.map((row,n)=>n===i?{...row,answer:e.target.value}:row)})}/></Field>
              </div>)}
            </>}
            {tab==="Facebook posts" && <>
              <p>Import published captions available through Facebook. Review suggested answers, current prices, and promotion dates before publishing.</p>
              <Button onClick={()=>action("import")}>Analyze available posts</Button>
              <Field label={bot.vision ? "Review a JSON export or screenshot" : "Review a Facebook JSON export"}
                hint="Only selected answers enter your draft. Check the transcription against the original.">
                <input type="file" accept={bot.vision ? ".json,image/png,image/jpeg" : ".json"}
                  onChange={e=>{void addFile(e.target.files?.[0]);e.target.value="";}}/>
              </Field>
              {combined.map((p,i)=>{
                const hint=suggestions[i];
                const conflict=(groups.get(hint.question)?.size ?? 0)>1;
                return <article key={p.post_id} className={s.block}>
                  <div className={s.row}><Badge>{hint.category}</Badge>
                    {p.permalink && <a href={p.permalink} target="_blank" rel="noreferrer">Original post ↗</a>}
                    <small>{p.posted_at?.slice(0,10)}</small></div>
                  <p>{p.message}</p>
                  {hint.promotion && <b>Check promotion expiry</b>}
                  {conflict && <b>Compare prices with similar posts</b>}
                  <Button onClick={()=>applyAnswers([{question:hint.question,answer:p.message,source:p.permalink||p.post_id,posted:p.posted_at??undefined}])}>Use in draft</Button>
                </article>;
              })}
              {more && <Button onClick={()=>action("posts")}>Show older posts</Button>}
            </>}
            {tab==="Follow-ups" && <>
              <p>Add up to seven daily follow-ups. Use {"{name}"} for a first name. Messenger eligibility and opt-outs are checked before sending.</p>
              <Button onClick={()=>update({followups:data.tenant.followup_templates})}>Copy client defaults</Button>
              {config.followups.map((line,i)=><Field key={i} label={"Day "+(i+1)}>
                <textarea value={line} onChange={e=>update({followups:config.followups.map((f,n)=>n===i?e.target.value:f)})}/>
              </Field>)}
              <div className={s.row}><Button disabled={config.followups.length>=7} onClick={()=>update({followups:[...config.followups,""]})}>Add day</Button>
                <Button disabled={!config.followups.length} onClick={()=>update({followups:config.followups.slice(0,-1)})}>Remove last day</Button></div>
            </>}
            {tab==="History" && <>
              <p>Restore a previous publication to your draft, then review and publish when ready.</p>
              {bot.versions?.map(v=><div className={s.row} key={v.version}>
                <History size={16}/><strong>Version {v.version}</strong>
                <span>{new Date(v.created_at).toLocaleString()}</span>
                <Button onClick={()=>action("restore",v.version)}>Restore</Button>
              </div>)}
            </>}
          </fieldset>
          {tab==="Facebook posts" && <div className={s.row} role="status">{progress}{busy && <Button onClick={()=>{stop.current=true;}}>Stop after batch</Button>}</div>}
          <div className={s.footer}>
            <span>{dirty ? "Unsaved changes" : "Draft"}</span>
            <Button disabled={busy} onClick={()=>action("save")}>Save draft</Button>
            <Button disabled={busy} variant="primary" onClick={()=>action("publish")}>Publish</Button>
          </div>
        </section>}
        <aside className={s.card}>
          <h3>Playground</h3>
          <p>Test a greeting or an FAQ after intake. No Messenger messages are sent. AI calls count toward usage.</p>
          {config && <div className={s.bubble}>{greeting(config)}</div>}
          <form className={s.stack} onSubmit={e=>{e.preventDefault();void action("preview");}}>
            <Field label="Customer message"><textarea required value={question} onChange={e=>setQuestion(e.target.value)} placeholder="How much is delivery?"/></Field>
            <Button disabled={busy || !question.trim() || (client && !bot.version)}><Send size={15}/>Test {client?"published bot":"draft"}</Button>
          </form>
          {reply && <div className={s.bubble} role="status">{reply}</div>}
        </aside>
      </div>
    </>}
  </>;
}
