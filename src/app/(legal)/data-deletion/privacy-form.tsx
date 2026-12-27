"use client";

import { useState, type FormEvent } from "react";
import { requestTopics } from "@/lib/privacy";
import styles from "../document.module.css";

export function PrivacyForm() {
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState("");
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/privacy-requests", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fields),
      });
      if (response.status === 429) return setError("Too many requests. Please try again in an hour.");
      if (response.status === 400) return setError("Check your email, request type and details, then try again.");
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!data.reference) throw new Error();
      setReceipt(data.reference);
    } catch {
      setError("We could not confirm receipt. Please try again later.");
    } finally { setBusy(false); }
  }
  if (receipt) return <div className={styles.form} role="status">
    <strong>Request received</strong>
    <p>Save your reference number <strong>{receipt}</strong> for follow-up. Your request is awaiting review.</p>
  </div>;
  return <form className={styles.form} method="post" action="/api/privacy-requests" onSubmit={submit}>
    <label>Contact email
      <input type="email" autoComplete="email" name="email" required maxLength={254} />
    </label>
    <label>Request type
      <select name="topic" required defaultValue="">
        <option disabled value="">Choose a request</option>
        {requestTopics.map(topic => <option key={topic}>{topic}</option>)}
      </select>
    </label>
    <label>Request details
      <textarea name="details" required maxLength={1200} rows={4} aria-describedby="privacy-help" />
    </label>
    <small id="privacy-help">Leave out passwords, access tokens, payment details and ID documents. We use your information to review and respond to this request.</small>
    {error && <p role="alert">{error}</p>}
    <button disabled={busy} type="submit">{busy ? "Sending…" : "Submit request"}</button>
  </form>;
}
