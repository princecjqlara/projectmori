"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, Facebook, RefreshCw, Server, ShieldCheck } from "lucide-react";
import { Badge, Button } from "./ui";
import styles from "./page-manager.module.css";

type Asset = { id: string; name: string; kind: string; facebook_id: string; expires_at: string; refresh: boolean };
type Connection = { id: string; name: string; type: string; status: string; connected_by?: string; updated_at: string; canTransfer:boolean };
type Metric = {
  id: string; state: string; quota?: number; used?: number; accepting?: boolean; tenants?: number;
  queue?: {last_tick:string|null; incoming:number; failed_replies:number; waiting_replies:number; oldest_reply:string|null};
  failed?: number; connections?: number; waiting?: number;
  backup?: string | null; migration?: string | null; forecast?: {daily:number;days:number} | null;
};
type Listing = {
  available: Asset[]; linked: Connection[];
  destinations: {id:string;name:string}[];
  health: { pending: number; stats: Metric[] } | null;
};
type Props = {
  request: (path: string, options?: RequestInit) => Promise<Listing>;
  refresh: () => Promise<void>;
  tenantId: string;
};

const describe = (error: unknown) => error instanceof Error ? error.message : "Please try again.";
const kind = (type: string) => type === "page" ? "Facebook Page" : "Ad account";

export function PageManager({ request, refresh, tenantId }: Props) {
  // A new client must never reuse the previous client's pending selection.
  return <Connections key={tenantId} request={request} refresh={refresh} tenantId={tenantId} />;
}

function Connections({ request, refresh, tenantId }: Props) {
  const [data, setData] = useState<Listing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [transfer, setTransfer] = useState<{pageId:string; destination:string} | null>(null);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision(n => n + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    request("facebook/pages", { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(reason => {
      if (!controller.signal.aborted) { setError(describe(reason)); setData(null); }
    });
    return () => controller.abort();
  }, [request, revision]);

  async function act(asset?: Asset) {
    if (busy) return;
    setError(""); setNotice(""); setBusy(true);
    try {
      if (!asset) {
        const reply: unknown = await request("facebook/connect", { method: "POST" });
        if (!reply || typeof reply !== "object" || !("url" in reply) || typeof reply.url !== "string")
          throw new Error("Facebook sign-in is unavailable.");
        window.location.assign(reply.url);
        return;
      }
      await request("facebook/pages", { method: "POST", body: JSON.stringify({ candidateId: asset.id }) });
      setNotice(asset.name + " connected. " + (asset.kind === "page" && !asset.refresh
        ? "Prepare and publish its bot in Bot Studio." : "Access has been verified."));
      reload();
      await refresh();
    } catch (reason) {
      setError(describe(reason));
    } finally { setBusy(false); }
  }
  async function move() {
    if (!transfer?.destination || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await request("facebook/pages", {method:"PATCH", body:JSON.stringify(transfer)});
      setTransfer(null); reload();
      setNotice("Transfer reserved. Select the receiving client and reconnect Facebook to finish.");
      await refresh();
    } catch (reason) { setError(describe(reason)); }
    finally { setBusy(false); }
  }
  return <div className={styles.manager}>
    <section className={styles.section}>
      <div className={styles.row}>
        <div><h2>Facebook Pages & ads</h2>
          <p>Sign in with your own Facebook account. Only the assets you assign will be connected.</p>
        </div>
        <div className={styles.actions}>
          <Button aria-label="Refresh connections" disabled={busy}
            onClick={() => { setError(""); reload(); }}><RefreshCw size={16} /></Button>
          <Button variant="primary" onClick={() => void act()} disabled={busy}><Facebook size={16} /> Connect Facebook</Button>
        </div>
      </div>
      {error && <p role="alert" className="form-error">{error}</p>}
      {notice && <p role="status"><Check size={16} /> {notice}</p>}
      {!data && !error && <p role="status">Loading Facebook assets…</p>}
    </section>
    {data && <>
      <section className={styles.section}>
        <h3>Available for assignment <Badge>{data.available.length}</Badge></h3>
        <p>{tenantId ? "Choose individual Pages or ad accounts for the current client. New bots start paused."
          : "Create or select a client to assign your Pages. You can authorize Facebook first."}</p>
        {data.available.length > 0 && <p className={styles.detail}>Unassigned choices expire after 24 hours or when you reconnect Facebook.</p>}
        {data.available.map(asset => <div className={styles.row} key={asset.id}>
          <div><strong>{asset.name}</strong>
            <small>{kind(asset.kind)} · {asset.facebook_id} · Available until {new Date(asset.expires_at).toLocaleString()}</small>
          </div>
          <Button disabled={busy || !tenantId} onClick={() => void act(asset)}>
            {asset.refresh ? "Refresh access" : "Assign to client"}
          </Button>
        </div>)}
      </section>
      {tenantId && <section className={styles.section}>
        <h3><ShieldCheck size={18} /> Assigned assets</h3>
        {!data.linked.length && <p>No assigned assets are visible to you yet.</p>}
        {data.linked.map(asset => <div className={styles.row} key={asset.id}>
          <div><strong>{asset.name}</strong>
            <small>{kind(asset.type)} · {asset.id} · {asset.connected_by || "Previous employee"} · {new Date(asset.updated_at).toLocaleDateString()}</small>
          </div>
          <Badge tone={asset.status === "connected" ? "green" : "yellow"}>{asset.status}</Badge>
          {asset.type === "page" && asset.canTransfer && data.destinations.length > 0 && (
            transfer?.pageId !== asset.id ?
              <Button disabled={busy} onClick={() => setTransfer({pageId:asset.id,destination:""})}>
                {asset.status === "transferred" ? "Resume transfer" : "Transfer"}
              </Button>
            : <div>
                <p>This stops the bot and cancels follow-ups. The old client keeps its contacts, messages and bot.
                  The new client needs a new connection and bot.</p>
                <div className={styles.actions}>
                  <select aria-label="Receiving client" value={transfer.destination}
                    onChange={e => setTransfer({...transfer,destination:e.target.value})}>
                    <option value="">Choose client…</option>
                    {data.destinations.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                  <Button variant="danger" disabled={busy || !transfer.destination} onClick={() => void move()}>
                    Stop and transfer
                  </Button>
                  <Button disabled={busy} onClick={() => setTransfer(null)}>Cancel</Button>
                </div>
              </div>
          )}
        </div>)}
      </section>}
      {data.health && <section className={styles.section}>
        <h3><Server size={18} /> Database health</h3>
        <p>{data.health.pending} incoming webhook batches waiting for delivery</p>
        {data.health.stats.map(entry => <div className={styles.row} key={entry.id}>
          <div><strong>{entry.id}</strong>
            {entry.quota && entry.used !== undefined &&
              <><small>{entry.tenants} clients · {(entry.used / 1e6).toFixed(1)} / {(entry.quota / 1e6).toFixed(1)} MB
                · {entry.failed} failed webhooks · {entry.connections} pool connections · {entry.waiting} waiting</small>
              {entry.queue && <small>
                Last completed worker cycle {entry.queue.last_tick ? new Date(entry.queue.last_tick).toLocaleString() : "unknown"}
                {" · "}{entry.queue.incoming} active webhook batches · {entry.queue.waiting_replies} replies waiting
                {" · "}{entry.queue.failed_replies} replies need review
                {entry.queue.oldest_reply && " · Oldest queued "+new Date(entry.queue.oldest_reply).toLocaleString()}
              </small>}
              <progress max={entry.quota} value={entry.used} aria-label={entry.id + " storage usage"} />
              <small>{entry.forecast ?
                `Estimated ${entry.forecast.days} days to write limit · +${(entry.forecast.daily / 1e6).toFixed(2)} MB/day`
                : "No upward trend or insufficient observations"}</small>
              <small>Last verified backup · {entry.backup ? new Date(entry.backup).toLocaleString() : "Not recorded"}
                {" · "}Schema · {entry.migration || "Untracked"}</small></>}
          </div>
          <div><Badge tone={entry.state === "healthy" ? "green" : "yellow"}>{entry.state}</Badge>
            <small>{entry.accepting ? "Open for new clients" : "Placement paused"}</small></div>
        </div>)}
      </section>}
    </>}
  </div>;
}
