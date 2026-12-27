"use client";
import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { maxOfferings, type Offering } from "@/lib/business";
import { analyzePost, exportedPosts, type Post, greeting, importOnboarding, studioSchema } from "@/lib/bot-studio";
import { onboardingSchema, type AgencyView, type Onboarding } from "@/lib/agency";
import { Badge, Button, Field, IconButton, Select } from "./ui";
import s from "./agency.module.css";

const identity = [
  ["representative","Business representative",100],["email","Contact email",254],
  ["phone","Phone number",50],["industry","Industry",200],
  ["links","Facebook Page, social profiles and website links",1500],
  ["volume","Typical inquiries per month",200],["challenges","What can we help with?",2000],
] as const;
const business = [
  ["description","What does the business offer?",500],["location","Location or service area",200],
  ["hours","Opening hours",160],["contact","Public contact details",200],
  ["payments","Payment methods",250],["fulfillment","Booking, shipping and delivery",500],
] as const;
const bot = [
  ["botName","Bot name",100],["language","Languages",200],["tone","Tone and personality",200],
  ["greeting","Opening message",1000],["questions","Questions to ask a customer",2000],
  ["handoff","When should a person take over?",1000],["followup","Follow-up preferences",1000],
  ["policies","Policies and promotions",4000],["faq","Questions and approved responses",8000],
] as const;

export function OnboardingEditor({client,submit}:{
  client:NonNullable<AgencyView["current"]>;
  submit:(body:Record<string,unknown>)=>Promise<boolean>;
}){
  const [draft,setDraft]=useState(client.details);
  const [error,setError]=useState("");
  const [question,setQuestion]=useState("");
  const [stage,setStage]=useState(0);
  const [posts,setPosts]=useState<Post[]>([]);
  const [limit,setLimit]=useState(10);
  async function analyze(file?:File) {
    if (!file) return;
    setError("");
    try {
      if(file.size>5000000) throw new Error();
      const list=exportedPosts(await file.text());
      if (!list.length) throw new Error();
      setPosts(list);
      setLimit(10);
    } catch {
      setPosts([]);
      setError("Choose a Facebook post export with captions, up to 1,000 posts and 5 MB.");
    }
  }
  const profile=draft.profile;
  const patch=(key:keyof Onboarding,value:string)=>setDraft({...draft,[key]:value});
  const products=(offerings:Offering[])=>setDraft({...draft,profile:{...profile,offerings}});
  const product=(i:number,changes:Partial<Offering>)=>products(profile.offerings.map((o,n)=>n===i?{...o,...changes}:o));
  const sample=importOnboarding(studioSchema.parse({name:client.name,fields:[],followups:[],autofill:true,answers:[],documents:[]}),
    draft,client.currency);
  const answers=sample.answers;
  const preview=answers[Number(question)]??answers[0];
  function save(send:boolean){
    const valid=onboardingSchema.safeParse(draft);
    if(!valid.success){setError(valid.error.issues[0].message);return;}
    if(send && (!draft.representative.trim() || !draft.email || !profile.description.trim())){
      setError("Fill in the representative, email and business description to send the draft for review.");
      return;
    }
    setError("");
    void submit({action:"onboard",details:valid.data,revision:client.revision,submit:send});
  }
  return <section className={s.box}>
    <div className={s.bar}><h3>Prepare your bot</h3>
      <Badge tone={client.submitted_at?"green":"sand"}>{client.submitted_at?"Submitted for review":"Draft"}</Badge></div>
    <p>Save and return at any time. These changes stay in the draft until your team reviews them and publishes a Page bot.</p>
    <div className={s.row}>{["Business","Offerings","Bot preferences","Preview"].map((name,i)=>
      <Button variant={stage===i?"primary":"default"} key={name} onClick={()=>setStage(i)}>{i+1}. {name}</Button>)}</div>
    {stage===0 && <div className={s.grid}>
      {identity.map(([key,label,max])=><Field label={label} key={key}>
        {max>300?<textarea value={draft[key]} maxLength={max} onChange={e=>patch(key,e.target.value)}/>:
          <input type={key==="email"?"email":"text"} value={draft[key]} maxLength={max} onChange={e=>patch(key,e.target.value)}/>}
      </Field>)}
    </div>}
    {stage===1 && <>
      <div className={s.grid}>
        {business.map(([key,label,max])=><Field key={key} label={label}>
          <textarea rows={2} value={profile[key]} maxLength={max}
            onChange={e=>setDraft({...draft,profile:{...profile,[key]:e.target.value}})}/>
        </Field>)}
      </div>
      <h3>Products and services</h3>
      {profile.offerings.map((o,i)=><div key={i} className={s.line}>
        <div className={s.grid}>
          <Field label="Name"><input value={o.name} maxLength={100} onChange={e=>product(i,{name:e.target.value})}/></Field>
          <Field label="Price type"><Select value={o.pricing} onChange={e=>product(i,{
            pricing:e.target.value as Offering["pricing"],price_minor:e.target.value==="quote"?null:o.price_minor,
          })}>
            <option value="quote">Upon request</option><option value="fixed">Fixed</option><option value="from">Starting at</option>
          </Select></Field>
          {o.pricing!=="quote" && <Field label={"Price ("+client.currency+")"}>
            <input type="number" step="0.01" min="0.01" defaultValue={o.price_minor===null?"":o.price_minor/100}
              onChange={e=>product(i,{price_minor:Math.round(Number(e.target.value)*100)})}/>
          </Field>}
          <Field label="Details"><input maxLength={250} value={o.details} onChange={e=>product(i,{details:e.target.value})}/></Field>
        </div>
        <IconButton label="Remove product" onClick={()=>products(profile.offerings.filter((_,j)=>j!==i))}><Trash2 size={15}/></IconButton>
      </div>)}
      {profile.offerings.length<maxOfferings && <Button onClick={()=>products([...profile.offerings,{name:"",pricing:"quote",price_minor:null,details:""}])}>
        <Plus size={15}/> Add product
      </Button>}
    </>}
    {stage===2 && <>
      <details>
        <summary>Prepare answers from Facebook posts ({draft.postAnswers.length} selected)</summary>
        <p>Use a JSON export before a Page is connected. The file stays on your device. Only selected answers are saved with your draft. Check prices and dates before submitting.</p>
        <Field label="Facebook post export">
          <input type="file" accept=".json" onChange={e=>{void analyze(e.target.files?.[0]);e.target.value="";}}/>
        </Field>
        {posts.length>0 && <p>{posts.length} captions available</p>}
        {posts.slice(0,limit).map(post=>{
          const hint=analyzePost(post);
          const used=draft.postAnswers.some(p=>p.answer===post.message);
          return <article key={post.post_id} className={s.line}>
            <div><strong>{hint.category}</strong> · {post.posted_at?.slice(0,10) ?? "Unknown date"}
            {hint.promotion && <Badge tone="sand">Check expiry</Badge>}
            <p>{post.message}</p></div>
            <Button disabled={used || draft.postAnswers.length>=50 || post.message.length>4000}
              onClick={()=>setDraft({...draft,postAnswers:[...draft.postAnswers,{
                question:hint.question,answer:post.message,posted:post.posted_at??undefined,
              }]})}>{used?"Added":post.message.length>4000?"Use a shorter excerpt":"Add to draft"}</Button>
          </article>;
        })}
        {posts.length>limit && <Button onClick={()=>setLimit(limit+10)}>More posts</Button>}
      </details>
      {draft.postAnswers.map((row,i)=><div key={i} className={s.line}>
        <div className={s.grid}>
          <Field label="Suggested question"><input maxLength={500} value={row.question}
            onChange={e=>setDraft({...draft,postAnswers:draft.postAnswers.map((r,j)=>i===j?{...r,question:e.target.value}:r)})}/></Field>
          <Field label="Draft answer"><textarea maxLength={4000} rows={3} value={row.answer}
            onChange={e=>setDraft({...draft,postAnswers:draft.postAnswers.map((r,j)=>i===j?{...r,answer:e.target.value}:r)})}/></Field>
        </div>
        <IconButton label="Remove draft answer" onClick={()=>setDraft({...draft,postAnswers:draft.postAnswers.filter((_,j)=>i!==j)})}><Trash2 size={15}/></IconButton>
      </div>)}
      <div className={s.grid}>
      {bot.map(([key,label,max])=><Field key={key} label={label}>
        {max>250?<textarea rows={3} value={draft[key]} onChange={e=>patch(key,e.target.value)} maxLength={max}/>:
          <input value={draft[key]} onChange={e=>patch(key,e.target.value)} maxLength={max}/>}
      </Field>)}
    </div></>}
    {stage===3 && <div className={s.note}>
      <h3>{draft.botName || client.name}</h3>
      <p>{greeting(sample)}</p>
      {preview?<><Field label="Try a sample customer question">
        <Select value={answers.indexOf(preview)} onChange={e=>setQuestion(e.target.value)}>
          {answers.map((a,i)=><option key={i} value={i}>{a.question}</option>)}
        </Select>
      </Field><strong>{preview.answer}</strong></>:<p>Add your business information under Offerings to preview responses.</p>}
      {sample.fields.length>0 && <details><summary>Intake questions</summary>
        {sample.fields.map((field,i)=><p key={field.key}>{i+1}. {field.label}</p>)}
      </details>}
      {sample.handoff && <p>Handoff · {sample.handoff}</p>}
      {sample.followups.map((message,i)=><p key={i}>Follow-up · {message}</p>)}
      <p>This preview uses your draft answers. It sends no messages and consumes no AI credits.</p>
    </div>}
    {error && <p role="alert" className={s.alert}>{error}</p>}
    <div className={s.bar}>
      <Button onClick={()=>save(false)}>Save draft</Button>
      {stage<3?<Button variant="primary" onClick={()=>setStage(stage+1)}>Continue</Button>:
        <Button variant="primary" onClick={()=>save(true)}>Submit for review</Button>}
    </div>
  </section>;
}
