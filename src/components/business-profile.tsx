"use client";

import { useRef, useState } from "react";
import { ArrowRight, Check, Plus, Store, Trash2 } from "lucide-react";
import {
  businessAnswers, businessProfileSchema, maxOfferings,
  type BusinessProfile, type Offering,
} from "@/lib/business";
import { moneyMinor } from "@/lib/domain";
import { Button, Field, IconButton, Modal, Select } from "./ui";
import { useApp } from "./context";

const steps = ["Business", "Pricing", "Review"];
const fields = [
  ["description", "What do you offer?", "Portraits and family photography in our studio or on location", 500],
  ["location", "Location or service area", "Quezon City and Metro Manila", 200],
  ["hours", "Business hours", "Tue–Sun, 9 am–6 pm", 160],
  ["contact", "Customer contact", "Business phone, email or website", 200],
  ["payments", "Payment methods", "GCash, card, cash", 250],
  ["fulfillment", "How do customers order or book?", "Include booking steps, deposits, delivery fees or lead times", 500],
] as const;
type Draft = Omit<Offering, "price_minor"> & { amount: string };

function AnswerList({ answers }: { answers: ReturnType<typeof businessAnswers> }) {
  return (
    <dl className="business-preview">
      {answers.map(({ question, answer }) => <div key={question}>
        <dt>{question}</dt><dd>{answer}</dd>
      </div>)}
    </dl>
  );
}

export function BusinessDialog({ workspace, onClose, onSave }: {
  workspace?: { name: string; currency: string; business_profile?: BusinessProfile | null };
  onClose: () => void;
  onSave: (name: string, profile: BusinessProfile | undefined) => Promise<void>;
}) {
  const currency = workspace?.currency ?? "PHP";
  const [name, setName] = useState(workspace?.name ?? "");
  const [profile, setProfile] = useState(() => businessProfileSchema.parse(workspace?.business_profile ?? {}));
  const [items, setItems] = useState<Draft[]>(() => profile.offerings.map(({price_minor, ...item}) => ({
    ...item, amount: price_minor === null ? "" : String(price_minor / 100),
  })));
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const preview = businessAnswers(profile, currency);

  function go(next: number) {
    setError("");
    setStep(next);
    requestAnimationFrame(() => {
      heading.current?.closest(".modal")?.scrollTo(0, 0);
      heading.current?.focus({ preventScroll: true });
    });
  }
  function update(index: number, patch: Partial<Draft>) {
    changeItems(items.map((item, i) => i === index ? { ...item, ...patch } : item));
  }
  function changeItems(next: Draft[]) {
    setItems(next);
    if (profile.approved) setProfile({ ...profile, approved: false });
  }
  async function advance() {
    if (busy) return;
    if (step === 0) {
      if (name.trim().length < 2) return setError("Enter a business name with at least two characters.");
      return go(1);
    }
    if (step === 1) {
      if (items.some(item => item.pricing !== "quote" &&
        (!/^\d+(\.\d{1,2})?$/.test(item.amount) || Number(item.amount) <= 0 || Number(item.amount) > 1e9))) {
        return setError("Enter a price above zero and up to 1 billion, with at most two decimal places.");
      }
      const result = businessProfileSchema.safeParse({
        ...profile,
        offerings: items.map(({ amount, ...item }) => ({
          ...item, price_minor: item.pricing === "quote" ? null : moneyMinor(amount),
        })),
      });
      if (!result.success) return setError(result.error.issues[0].message);
      setProfile(result.data);
      return go(2);
    }
    setBusy(true);
    try {
      await onSave(name.trim(), preview.length ? profile : undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save your business profile. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={workspace ? "Business profile" : "Create your workspace"}
      onClose={busy ? () => {} : onClose}>
      <form className="form-stack business-form" onSubmit={e => { e.preventDefault(); void advance(); }}>
        <ol className="business-steps">
          {steps.map((label, i) => (
            <li key={label} aria-current={i === step ? "step" : undefined} className={i <= step ? "reached" : ""}>
              {i < step ? <Check size={15} /> : i + 1} {label}
            </li>
          ))}
        </ol>
        <div className="business-intro">
          <h3 tabIndex={-1} ref={heading}>
            {["Tell us about your business", "Products and services", name.trim()][step]}
          </h3>
          <p>{[
            "Use details your team can share with customers. Only the name is required.",
            `Save rates in ${currency} to use in orders. You can also add them later in Settings.`,
            preview.length ? "Review the answers your team can use with customers." : "Add your details and pricing anytime in Settings.",
          ][step]}</p>
        </div>
        {step === 0 && <>
          {!workspace && <Field label="Business or workspace name">
            <input required minLength={2} maxLength={100} value={name} autoComplete="organization"
              onChange={e => setName(e.target.value)} placeholder="Mori Studio" />
          </Field>}
          <div className="business-fields">
            {fields.map(([key, label, placeholder, maxLength]) => {
              const props = { maxLength, placeholder, value: profile[key],
                onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
                  setProfile({ ...profile, [key]: e.target.value, approved: false }) };
              return <Field key={key} label={label}>
                {maxLength === 500 ? <textarea rows={2} {...props} /> : <input {...props} />}
              </Field>;
            })}
          </div>
        </>}
        {step === 1 && <>
          {items.map((item, i) => (
            <fieldset key={i} className="business-item">
              <legend>Item {i + 1}</legend>
              <div className="business-item-title">
                <Field label="Product or service">
                  <input required maxLength={100} value={item.name} placeholder="Portrait session"
                    onChange={e => update(i, { name: e.target.value })} />
                </Field>
                <IconButton type="button" label={`Remove item ${i + 1}`} onClick={() => changeItems(items.filter((_, n) => n !== i))}>
                  <Trash2 size={17} />
                </IconButton>
              </div>
              <div className="form-row">
                <Field label="Pricing">
                  <Select value={item.pricing} onChange={e => update(i, { pricing: e.target.value as Offering["pricing"] })}>
                    <option value="fixed">Fixed price</option>
                    <option value="from">Starting at</option>
                    <option value="quote">On request</option>
                  </Select>
                </Field>
                {item.pricing !== "quote" && <Field label={`Price (${currency})`}>
                  <input inputMode="decimal" maxLength={13} required value={item.amount} placeholder="1500.00"
                    onChange={e => update(i, { amount: e.target.value })} />
                </Field>}
              </div>
              <Field label="What's included or how it's priced">
                <input maxLength={250} value={item.details} placeholder="Per session, includes 5 edited photos"
                  onChange={e => update(i, { details: e.target.value })} />
              </Field>
            </fieldset>
          ))}
          {items.length < maxOfferings && <Button type="button" className="business-add"
            onClick={() => {
              changeItems([...items, { name: "", pricing: "fixed", amount: "", details: "" }]);
              requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".business-item:last-of-type input")?.focus());
            }}>
            <Plus size={16} /> Add product or service
          </Button>}
        </>}
        {step === 2 && preview.length > 0 && <>
          <AnswerList answers={preview} />
          <label className="business-approval">
            <input type="checkbox" checked={profile.approved}
              onChange={e => setProfile({ ...profile, approved: e.target.checked })} />
            <span>Approve these answers for the assistant
              <small>Knowledge search and the chatbot can use these details in replies. This does not turn on the chatbot.</small>
            </span>
          </label>
        </>}
        {error && <p role="alert" className="form-error">{error}</p>}
        <div className="form-actions">
          {step > 0 && <Button type="button" disabled={busy} onClick={() => go(step - 1)}>Back</Button>}
          <Button variant="primary" disabled={busy} type="submit">
            {step === 0 ? "Continue to pricing" : step === 1 ? "Review" :
              busy ? "Saving…" : workspace ? "Save profile" : "Create workspace"}
            {step !== 2 && <ArrowRight size={15} />}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function BusinessSettings() {
  const { data: { tenant }, mutate, notify } = useApp();
  const [editing, setEditing] = useState(false);
  const profile = tenant.business_profile;
  const answers = profile && businessAnswers(profile, tenant.currency);
  return (
    <section className="panel settings-card">
      <div className="panel-heading">
        <div>
          <h2>Business profile & pricing</h2>
          <p>{answers?.length
            ? profile?.approved ? "Approved for assistant replies." : "Available to your team only."
            : "Add your services, rates and ordering details for your team."}</p>
        </div>
        <Store size={20} />
      </div>
      {!!answers?.length && <AnswerList answers={answers} />}
      {["head", "admin"].includes(tenant.role) && <Button onClick={() => setEditing(true)}>
        {answers?.length ? "Edit business profile" : "Set up business profile"}
      </Button>}
      {editing && <BusinessDialog workspace={tenant} onClose={() => setEditing(false)}
        onSave={async (_, business_profile) => {
          await mutate("PATCH", "settings", { business_profile: business_profile ?? {} });
          setEditing(false);
          notify("Business profile saved.");
        }} />}
    </section>
  );
}
