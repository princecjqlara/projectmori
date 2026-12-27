"use client";
import { useState, useEffect, useCallback, useRef, useLayoutEffect, useSyncExternalStore } from "react";
import type { Session } from "@supabase/supabase-js";
import {
  LayoutDashboard,
  CalendarDays,
  MessagesSquare,
  Users,
  Columns3,
  ShoppingBag,
  Layers3,
  BookOpen,
  Settings2,
  Bot,
  PanelsTopLeft,
  ChevronsUpDown,
  Search,
  LogOut,
  Menu,
  CheckCircle2,
  AlertCircle,
  X,
  Loader2,
  Building2,
} from "lucide-react";
import { roleLabels } from "@/lib/agency";
import type { Snapshot, Role } from "@/lib/types";
import { getConnectivity, subscribeConnectivity } from "@/lib/connectivity";
import { hydrateSnapshot } from "@/lib/sync-engine";
import { facebookConnectionNotice, type FacebookConnectionNotice } from "@/lib/facebook-connection";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { directUploadThreshold, uploadBucket, uploadLimits } from "@/lib/uploads";
import { AppContext } from "./context";
import { MoriLogo } from "./mori-logo";
import { Button, IconButton, Avatar, Badge } from "./ui";
import { Agency } from "./agency";
import { PageManager } from "./page-manager";
import { BotStudio } from "./bot-studio";
import { Overview, CalendarView, ReportsView } from "./dashboard";
import {
  ContactsView,
  PipelineView,
  OrdersView,
  InboxView,
  ContactProfile,
  ContactForm,
  OrderForm,
} from "./crm";
import { AdsView, KnowledgeView, SettingsView } from "./management";


const nav = [
  { label: "Clients & team", id: "agency", icon: Building2 },
  { label: "Facebook Pages", id: "pages", icon: PanelsTopLeft },
  { label: "Bot Studio", id: "studio", icon: Bot },
  { label: "Overview", id: "overview", icon: LayoutDashboard },
  { label: "Performance calendar", id: "calendar", icon: CalendarDays },
  { label: "Conversations", id: "inbox", icon: MessagesSquare },
  { label: "Contacts", id: "contacts", icon: Users },
  { label: "Sales pipeline", id: "pipeline", icon: Columns3 },
  { label: "Orders", id: "orders", icon: ShoppingBag },
  { label: "Ad creatives", id: "ads", icon: Layers3 },
  { label: "Reports & patterns", id: "reports", icon: BookOpen },
  { label: "Knowledge & FAQ", id: "knowledge", icon: BookOpen },

  { label: "Settings", id: "settings", icon: Settings2 },
];
export default function Workspace() {
  const router = useRouter();
  const [authReady, setAuthReady] = useState(false);
  const [data, setData] = useState<Snapshot | null>(null),
    [session, setSession] = useState<Session | null>(null),
    [tenantId, setTenantId] = useState(""),
    [workspaces, setWorkspaces] = useState<
      { id: string; name: string; role: Role }[]
    >([]);
  const [page, setPage] = useState("agency"),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [sidebar, setSidebar] = useState(false);
  const [employee, setEmployee] = useState<Role | null>(null),
    [directoryRevision, setDirectoryRevision] = useState(0),
    [newContact, setNewContact] = useState(false),
    [orderContact, setOrderContact] = useState<string | undefined>(),
    [newOrder, setNewOrder] = useState(false),
    [contactId, setContactId] = useState<string | null>(null);
  const [search, setSearch] = useState(""),
    [searchOpen, setSearchOpen] = useState(false),
    [toast, setToast] = useState<{ message: string; tone: string } | null>(
      null,
    );
  const [facebookNotice, setFacebookNotice] = useState<FacebookConnectionNotice | null>(null);
  const notify = useCallback((message: string, tone = "success") => {
    setToast({ message, tone });
  }, []);
  const activeWorkspace = useRef({ tenantId, userId: session?.user.id });
  useLayoutEffect(() => {
    activeWorkspace.current = { tenantId, userId: session?.user.id };
  }, [tenantId, session]);
  const connectivity = useSyncExternalStore(subscribeConnectivity, getConnectivity, () => "online");
  const facebookClient = useRef<string | null>(null);
  const readFacebookNotice = useCallback(() => {
    const clean = new URL(window.location.href);
    const notice = facebookConnectionNotice(clean.searchParams);
    if (!notice) return;
    facebookClient.current=clean.searchParams.get("client");
    clean.searchParams.delete("client");
    setPage("pages");
    setFacebookNotice(notice);
    notify(notice.message, notice.tone);
    clean.searchParams.delete("facebook");
    clean.searchParams.delete("facebook_issues");
    window.history.replaceState({}, "", clean);
  }, [notify]);
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(null), 5000);
      return () => clearTimeout(timer);
    }
  }, [toast]);
  useEffect(() => {
    let active = true;
    const client = supabase();
    const applySession = (next: Session | null) => {
      if (!active) return;
      if (activeWorkspace.current.userId !== next?.user.id) {
        setData(null); setTenantId(""); setContactId(null); setWorkspaces([]); setEmployee(null); setPage("agency");
        setNewContact(false); setNewOrder(false); setSearch("");
      }
      if (next) readFacebookNotice();
      setSession(next);
      setAuthReady(true);
      if (!next) {
        setData(null); setTenantId(""); setWorkspaces([]);
        router.replace("/sign-in");
      }
    };
    client.auth.getSession().then(({ data, error }) => applySession(error ? null : data.session));
    const { data: listener } = client.auth.onAuthStateChange((_event, next) => applySession(next));
    return () => { active = false; listener.subscription.unsubscribe(); };
  }, [router, readFacebookNotice]);
  const lastSnapshot = useRef<{ key: string; tag: string; value: Snapshot } | null>(null);
  const request = useCallback(
    async (path: string, options: RequestInit = {}) => {
      const key = session?.user.id + ":" + tenantId + ":" + path;
      const previous = path.startsWith("snapshot?") && lastSnapshot.current?.key === key ? lastSnapshot.current : null;
      const result = await fetch(`/api/${path}`, {
        ...options,
        headers: {
          ...(options.body instanceof FormData
            ? {}
            : { "Content-Type": "application/json" }),
          Authorization: `Bearer ${session?.access_token || ""}`,
          "x-tenant-id": tenantId,
          ...(previous ? { "If-None-Match": previous.tag } : {}),
          ...options.headers,
        },
      });
      if (result.status === 304 && previous) return previous.value;
      if (!result.ok && path.startsWith("snapshot?")) lastSnapshot.current = null;
      if (result.status === 413) throw new Error("Upload too large. Please try a smaller file.");
      const json = await result.json().catch(() => {
        throw Object.assign(new Error("Server response was incomplete. Please retry."), { status: result.status });
      });
      if (result.status === 401) {
        await supabase().auth.signOut({ scope: "local" });
        router.replace("/sign-in");
      }
      if (!result.ok) throw Object.assign(new Error(json.error || "The request failed."), { status: result.status });
      const tag = result.headers.get("etag");
      if (path.startsWith("snapshot?") && tag) lastSnapshot.current = { key, tag, value: json };
      return json;
    },
    [session, tenantId, router],
  );
  useEffect(() => {
    if (!session) return;
    let active = true;
    request("workspaces?directory=1")
      .then(({accounts:list,employee:role}) => {
        if (!active) return;
        setEmployee(role);
        setWorkspaces(list);
        const returnedClient=facebookClient.current;
        facebookClient.current=null;
        if (tenantId && !list.some((w:{id:string})=>w.id===tenantId)) {
          setData(null); setContactId(null); setNewContact(false); setNewOrder(false); setSearch("");
        }
        if (!list.length) {
          setTenantId("");
          setData(null);

        } else
          setTenantId((current) =>
            returnedClient && list.some((w:{id:string})=>w.id===returnedClient) ? returnedClient :
            list.some((w: { id: string }) => w.id === current)
              ? current
              : list[0].id,
          );
        setError("");
      })
      .catch((e) => { if (active) setError(e.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [session, request, directoryRevision, tenantId]);
  const refreshSequence = useRef(0);
  const pendingRefresh = useRef<AbortController | null>(null);
  const mode = !employee && workspaces.find(w=>w.id===tenantId)?.role!=="client" ? "full" :
    contactId || newOrder ? "full" : ["agency","pages","studio","knowledge","settings","contacts","overview","reports","calendar","ads"].includes(page) ? page : "full";
  const refreshSnapshot = useCallback(async () => {
    if (!session || !tenantId) return;
    pendingRefresh.current?.abort();
    const controller = new AbortController();
    pendingRefresh.current = controller;
    const sequence = ++refreshSequence.current;
    return hydrateSnapshot({ requireLiveAccess:true, userId: session.user.id, tenantId, request: () => request("snapshot?view="+mode,{signal:controller.signal}) }).then(result => {
      if (
        sequence !== refreshSequence.current ||
        activeWorkspace.current.userId !== session.user.id ||
        activeWorkspace.current.tenantId !== tenantId
      )
        return;
      if (result.snapshot) {
        setData(result.snapshot);
        setError("");
      } else {
        throw new Error("Cannot load the workspace.");
      }
    }).catch(e => {
      if (sequence === refreshSequence.current && activeWorkspace.current.userId === session.user.id && activeWorkspace.current.tenantId === tenantId) {
        setData(null);
        if (e?.status === 403 || e?.status === 404) {
          lastSnapshot.current=null;
          setWorkspaces([]);
          setTenantId("");
          setEmployee(null);
          setDirectoryRevision(v=>v+1);
        }
        setError(e instanceof Error ? e.message : "Cannot load the workspace.");
      }
    })
    .finally(()=>{if(pendingRefresh.current===controller) pendingRefresh.current=null;});
  }, [session, tenantId, request, mode]);
  const refresh = useCallback(async () => {
    setLoading(true);
    try { await refreshSnapshot(); }
    finally { setLoading(false); }
  }, [refreshSnapshot]);
  useEffect(() => {
    void refreshSnapshot();
    if (session && tenantId) {
      let timer: ReturnType<typeof setTimeout>, stopped=false;
      let lastInput=Date.now();
      const activity=()=>{lastInput=Date.now();};
      const schedule=()=>{
        const idle=Date.now()-lastInput>120000;
        const delay=idle ? 180000 : page==="inbox" ? 30000 : 60000;
        timer=setTimeout(async ()=>{
          if (!document.hidden && !pendingRefresh.current) await refreshSnapshot();
          if(!stopped) schedule();
        },delay+Math.random()*5000);
      };
      schedule();
      window.addEventListener("pointerdown",activity);
      window.addEventListener("keydown",activity);
      const onVisible = () => {
        if (!document.hidden && !pendingRefresh.current) {activity();void refreshSnapshot();}
      };
      document.addEventListener("visibilitychange", onVisible);
      return () => {
        stopped=true;clearTimeout(timer);
        window.removeEventListener("pointerdown",activity);
        window.removeEventListener("keydown",activity);
        document.removeEventListener("visibilitychange", onVisible);
      };
    }
  }, [refreshSnapshot, session, tenantId,page]);
  async function mutate(method: string, path: string, body?: any) {
    setBusy(true);
    try {
      const result = await request(path, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      // Reconcile quietly; the response already reflects this mutation.
      await refreshSnapshot();
      return result;
    } catch (e) {
      const message = e instanceof Error ? e.message : "The operation failed.";
      notify(message, "error");
      throw e;
    } finally {
      setBusy(false);
    }
  }
  async function upload(path: string, file: File) {
    setBusy(true);
    try {
      const kind = path === "knowledge" ? "knowledge" : "media";
      if (file.size > uploadLimits[kind])
        throw new Error(`Choose a file up to ${uploadLimits[kind] / 1024 / 1024} MB.`);
      let body: FormData | string;
      if (file.size > directUploadThreshold) {
        const info = { kind, name: file.name, type: file.type, size: file.size };
        const ticket = await request("uploads", { method: "POST", body: JSON.stringify(info) });
        const { error } = await supabase().storage.from(uploadBucket)
          .uploadToSignedUrl(ticket.path, ticket.token, file);
        if (error) throw new Error("Large file upload failed. Try again.");
        body = JSON.stringify({ ...info, id: ticket.id });
      } else {
        body = new FormData();
        body.set("file", file);
      }
      const result = await request(path, { method: "POST", body });
      await refreshSnapshot();
      return result;
    } catch (e) {
      notify(e instanceof Error ? e.message : "Upload failed.", "error");
      throw e;
    } finally {
      setBusy(false);
    }
  }
  function navigate(id: string) {
    setPage(id);
    setSidebar(false);
    setSearchOpen(false);
  }
  const openOrder = (id?: string) => {
    setOrderContact(id);
    setNewOrder(true);
  };
  const selected = data?.mode==="full" && data.contacts.find((c) => c.id === contactId);
  const [results,setResults]=useState<{key:string;contacts:Snapshot["contacts"]}|null>(null);
  const searchKey=JSON.stringify([session?.user.id,tenantId,data?.revision,search]);
  useEffect(()=>{
    if(!search.trim() || !tenantId || data?.tenant.role==="client") return;
    const controller=new AbortController();
    const timer=setTimeout(()=>void request("directory?q="+encodeURIComponent(search.trim().slice(0,200)),{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted)setResults({key:searchKey,contacts:value.contacts.slice(0,6)});})
      .catch(()=>{}),250);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[searchKey,tenantId,search,request,data?.tenant.role]);
  const filtered=results?.key===searchKey?results.contacts:[];
  function selectClient(id: string) {
    if (id !== tenantId || !id) {
      setTenantId(id);
      setData(null);
      setContactId(null);
      setNewContact(false);
      setNewOrder(false);
      setSearch("");
      setLoading(true);
    } else void refreshSnapshot();
    setDirectoryRevision(v=>v+1);
    navigate("agency");
  }
  const role = data?.tenant.role ?? workspaces.find(w=>w.id===tenantId)?.role ?? employee;
  const client = role === "client";
  const links = nav.filter(item => {
    if (client) return ["agency", "studio"].includes(item.id);
    if (item.id === "agency" || item.id === "pages") return !!employee;
    return !!tenantId;
  }).map(item=>client && item.id==="agency" ? {...item,label:"My business"} : item);
  const current = links.find(n=>n.id===page) ?? links[0];
  const view = current?.id;
  const title = current?.label || "Account";
  const agency = <Agency tenantId={tenantId} role={role} request={request} onSelect={selectClient} navigate={navigate} />;
  const pages = <>
    {data && <div className="page-heading"><div><span className="eyebrow">Selected client</span><h1>{data.tenant.name}</h1></div>
      <Button onClick={()=>navigate("agency")}>Clients & team</Button>
    </div>}
    <PageManager tenantId={tenantId} request={request} refresh={refresh} />
  </>;
  if (!authReady || !session) return <div className="auth-loading" role="status"><Loader2 className="spin" /> Checking your session…</div>;
  return (
    <div className="app-shell">
      {sidebar && (
        <div className="sidebar-scrim" onClick={() => setSidebar(false)} />
      )}
      <aside className={`sidebar ${sidebar ? "is-open" : ""}`}>
        <Link onClick={() => navigate("overview")} className="brand" href="/" aria-label="Mori home">
          <MoriLogo />
        </Link>
        <button
          className="workspace-picker"
          onClick={() => navigate("agency")}
        >
          <span className="workspace-icon">
            {(data?.tenant.name || "Mori")[0]}
          </span>
          <span>
            <strong>{data?.tenant.name || "Your workspace"}</strong>
            <small>{role ? roleLabels[role] : "Mori"}</small>
          </span>
          <ChevronsUpDown size={15} />
        </button>
        {workspaces.length > 1 && (
          <select
            className="workspace-select"
            aria-label="Switch workspace"
            value={tenantId}
            onChange={(e) => selectClient(e.target.value)}
          >
            {workspaces.map((w) => (
              <option value={w.id} key={w.id}>
                {w.name} · {roleLabels[w.role]}
              </option>
            ))}
          </select>
        )}
        <span className="nav-label">{client ? "CLIENT PORTAL" : "WORKSPACE"}</span>
        <nav>
          {links.map(n => (
            <button key={n.id} aria-label={n.label} aria-current={view===n.id ? "page" : undefined}
              className={`nav-item ${view===n.id ? "active" : ""}`} onClick={()=>navigate(n.id)}>
              <n.icon size={18} /><span>{n.label}</span>
              {n.id==="inbox" && data?.contacts.some(c=>c.bot_state==="human") &&
                <span className="nav-count">{data.contacts.filter(c=>c.bot_state==="human").length}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button className="user-card" aria-label="Sign out" onClick={async () => {
            setData(null); setTenantId(""); setSession(null);
            await supabase().auth.signOut(); router.replace("/sign-in");
          }}>
            <Avatar name={session?.user.user_metadata.full_name || session?.user.email || "Your account"} size="small" />
            <span><strong>{session?.user.user_metadata.full_name || session?.user.email?.split("@")[0] || "Your account"}</strong><small>{role ? roleLabels[role] : "Signed in"}</small></span>
            <LogOut size={15} />
          </button>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <IconButton
              label="Open navigation"
              className="mobile-nav"
              onClick={() => setSidebar(true)}
            >
              <Menu size={20} />
            </IconButton>
            <span>Workspace</span>
            <span className="breadcrumb-slash">/</span>
            <strong>{title}</strong>
          </div>
          <div className="topbar-actions">
            {!client && !!data && <div className="global-search">
              <Search size={16} />
              <input
                aria-label="Search contacts"
                placeholder="Search anything..."
                value={search}
                onFocus={() => setSearchOpen(true)}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setSearchOpen(true);
                }}
              />
              <kbd>⌕</kbd>
              {searchOpen && search && (
                <div className="search-results">
                  <span className="eyebrow">CONTACTS</span>
                  {filtered?.length ? (
                    filtered.map((c) => (
                      <button
                        key={c.id}
                        onClick={() => {
                          setContactId(c.id);
                          setSearchOpen(false);
                          setSearch("");
                        }}
                      >
                        <Avatar name={c.name} size="small" />
                        <span>
                          {c.name}
                          <small>{c.email || c.phone}</small>
                        </span>
                      </button>
                    ))
                  ) : (
                    <p>No matching contacts.</p>
                  )}
                </div>
              )}
            </div>}
            <span className="topbar-divider" />
            <Badge tone={connectivity === "online" ? "green" : "yellow"}>{connectivity === "online" ? "Live workspace" : "Offline"}</Badge>
          </div>
        </header>
        <main className="main-content">
          {error && (
            <div className="error-banner">
              <AlertCircle size={18} />
              <span>{error}</span>
              <Button onClick={() => tenantId ? void refresh() : window.location.reload()}>Retry</Button>

            </div>
          )}
          {(loading || !!tenantId) && !data && !error ? (
            <div className="loading-state">
              <Loader2 className="spin" />
              Loading your workspace…
            </div>
          ) : (
            data && (data.mode!==mode && !(mode==="contacts" && data.mode==="full") && !contactId && !newOrder ? <div className="muted" role="status">Loading view…</div> : (
              <AppContext.Provider
                key={JSON.stringify([tenantId,role,data.resources.map(r=>r.id).sort()])}
                value={{
                  data,
                  userId: session!.user.id,
                  busy,
                  request,
                  mutate,
                  upload,
                  notify,
                  refresh,
                  openContact: setContactId,
                  openOrder,
                  navigate,
                }}
              >
                {view === "overview" && (
                  <Overview onAdd={() => setNewContact(true)} />
                )}
                {view === "calendar" && <CalendarView />}
                {view === "reports" && <ReportsView />}
                {view === "contacts" && (
                  <ContactsView onAdd={() => setNewContact(true)} />
                )}
                {view === "pipeline" && <PipelineView />}
                {view === "orders" && <OrdersView onAdd={() => openOrder()} />}
                {view === "inbox" && <InboxView />}
                {view === "ads" && <AdsView />}
                {view === "knowledge" && <KnowledgeView />}
                {view === "agency" && agency}
                {view === "pages" && pages}
                {view === "studio" && <BotStudio />}
                {view === "settings" && <SettingsView connectionNotice={facebookNotice} />}
                {!client && contactId && !selected && <div role="status" className="muted">
                  {data.mode==="full"?"Contact unavailable.":"Loading contact…"}
                  <Button onClick={()=>setContactId(null)}>Close</Button>
                </div>}
                {!client && selected && (
                  <ContactProfile key={selected.id}
                    contact={selected}
                    onClose={() => setContactId(null)}
                  />
                )}
                {!client && newContact && (
                  <ContactForm onClose={() => setNewContact(false)} />
                )}
                {!client && newOrder && (
                  <OrderForm
                    contactId={orderContact}
                    onClose={() => setNewOrder(false)}
                  />
                )}
              </AppContext.Provider>
            ))
          )}
          {!data && !tenantId && !loading && !error && (employee
            ? (view==="pages" ? pages : agency)
            : <div className="welcome-empty"><Building2 size={38} />
                <h1>Waiting for an invitation</h1>
                <p>Ask your Mori team to assign this email to a client account.</p>
                <Button onClick={()=>setDirectoryRevision(v=>v+1)}>Check access</Button>
              </div>)}
        </main>
        <footer className="app-footer">
          <span>Made for meaningful connections.</span>
          <span>
            {loading ? "Refreshing…" : "Your workspace"}
            <span className="footer-dot">·</span>
            {data?.tenant.timezone || "Asia/Manila"}
          </span>
        </footer>
      </div>
      {toast && (
        <div role="status" className={`toast ${toast.tone}`}>
          {toast.tone === "error" ? (
            <AlertCircle size={18} />
          ) : (
            <CheckCircle2 size={18} />
          )}
          <span>{toast.message}</span>
          <button
            onClick={() => setToast(null)}
            aria-label="Dismiss notification"
          >
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}
