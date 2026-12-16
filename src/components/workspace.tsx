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
  UsersRound,
  ChevronsUpDown,
  Search,
  Plus,
  ChevronDown,
  LogOut,
  Command,
  Leaf,
  PanelLeftClose,
  Menu,
  CheckCircle2,
  AlertCircle,
  X,
  Loader2,
  ExternalLink,
  Building2,
} from "lucide-react";
import type { Snapshot } from "@/lib/types";
import { getConnectivity, subscribeConnectivity } from "@/lib/connectivity";
import { hydrateSnapshot } from "@/lib/sync-engine";
import { facebookConnectionNotice, type FacebookConnectionNotice } from "@/lib/facebook-connection";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { directUploadThreshold, uploadBucket, uploadLimits } from "@/lib/uploads";
import { AppContext } from "./context";
import { Button, IconButton, Avatar, Badge } from "./ui";
import { BusinessDialog } from "./business-profile";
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
import { AdsView, KnowledgeView, TeamView, SettingsView } from "./management";

const nav = [
  { label: "Overview", id: "overview", icon: LayoutDashboard },
  { label: "Performance calendar", id: "calendar", icon: CalendarDays },
  { label: "Conversations", id: "inbox", icon: MessagesSquare },
  { label: "Contacts", id: "contacts", icon: Users },
  { label: "Sales pipeline", id: "pipeline", icon: Columns3 },
  { label: "Orders", id: "orders", icon: ShoppingBag },
  { label: "Ad creatives", id: "ads", icon: Layers3 },
  { label: "Reports & patterns", id: "reports", icon: BookOpen },
  { label: "Knowledge & FAQ", id: "knowledge", icon: BookOpen },
  { label: "Team & access", id: "team", icon: UsersRound },
  { label: "Settings", id: "settings", icon: Settings2 },
];
export default function Workspace() {
  const router = useRouter();
  const [authReady, setAuthReady] = useState(false);
  const [data, setData] = useState<Snapshot | null>(null),
    [session, setSession] = useState<Session | null>(null),
    [tenantId, setTenantId] = useState(""),
    [workspaces, setWorkspaces] = useState<
      { id: string; name: string; role: string }[]
    >([]);
  const [page, setPage] = useState("overview"),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [sidebar, setSidebar] = useState(false);
  const [createWorkspace, setCreateWorkspace] = useState(false),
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
  const readFacebookNotice = useCallback(() => {
    const notice = facebookConnectionNotice(new URLSearchParams(window.location.search));
    if (!notice) return;
    setPage("settings");
    setFacebookNotice(notice);
    notify(notice.message, notice.tone);
    const clean = new URL(window.location.href);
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
        setData(null); setTenantId(""); setContactId(null);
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
      const key = session?.user.id + ":" + tenantId;
      const previous = path === "snapshot" && lastSnapshot.current?.key === key ? lastSnapshot.current : null;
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
      if (!result.ok && path === "snapshot") lastSnapshot.current = null;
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
      if (path === "snapshot" && tag) lastSnapshot.current = { key, tag, value: json };
      return json;
    },
    [session, tenantId, router],
  );
  useEffect(() => {
    if (!session) return;
    let active = true;
    request("workspaces")
      .then((list) => {
        if (!active) return;
        setWorkspaces(list);
        if (!list.length) {
          setTenantId("");
          setData(null);
          setCreateWorkspace(true);
        } else
          setTenantId((current) =>
            list.some((w: { id: string }) => w.id === current)
              ? current
              : list[0].id,
          );
        setError("");
      })
      .catch((e) => { if (active) setError(e.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [session, request]);
  const refreshSequence = useRef(0);
  const refreshSnapshot = useCallback(async () => {
    if (!session || !tenantId) return;
    const sequence = ++refreshSequence.current;
    return hydrateSnapshot({ userId: session.user.id, tenantId, request }).then(result => {
      if (
        sequence !== refreshSequence.current ||
        activeWorkspace.current.userId !== session.user.id ||
        activeWorkspace.current.tenantId !== tenantId
      )
        return;
      if (result.snapshot) {
        setData(result.snapshot);
        setError(result.source === "cache" ? "Offline mode: showing the latest cached workspace." : "");
      } else {
        throw new Error("Cannot load the workspace.");
      }
    }).catch(e => {
      if (sequence === refreshSequence.current && activeWorkspace.current.userId === session.user.id && activeWorkspace.current.tenantId === tenantId) {
        setData(null);
        setError(e instanceof Error ? e.message : "Cannot load the workspace.");
      }
    });
  }, [session, tenantId, request]);
  const refresh = useCallback(async () => {
    setLoading(true);
    try { await refreshSnapshot(); }
    finally { setLoading(false); }
  }, [refreshSnapshot]);
  useEffect(() => {
    void refreshSnapshot();
    if (session && tenantId) {
      // Pause hidden tabs and avoid synchronizing all clients at once.
      const timer = setInterval(() => {
        if (!document.hidden) void refreshSnapshot();
      }, 120000 + Math.random() * 30000);
      const onVisible = () => {
        if (!document.hidden) void refreshSnapshot();
      };
      document.addEventListener("visibilitychange", onVisible);
      return () => {
        clearInterval(timer);
        document.removeEventListener("visibilitychange", onVisible);
      };
    }
  }, [refreshSnapshot, session, tenantId]);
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
  const selected = data?.contacts.find((c) => c.id === contactId);
  const filtered = search.trim()
    ? data?.contacts
        .filter((c) =>
          `${c.name} ${c.phone || ""} ${c.email || ""}`
            .toLowerCase()
            .includes(search.toLowerCase()),
        )
        .slice(0, 6)
    : [];
  const title = nav.find((n) => n.id === page)?.label || "Overview";
  if (!authReady || !session) return <div className="auth-loading" role="status"><Loader2 className="spin" /> Checking your session…</div>;
  return (
    <div className="app-shell">
      {sidebar && (
        <div className="sidebar-scrim" onClick={() => setSidebar(false)} />
      )}
      <aside className={`sidebar ${sidebar ? "is-open" : ""}`}>
        <Link onClick={() => navigate("overview")} className="brand" href="/" aria-label="Mori home">
          <span className="brand-mark">
            <Leaf size={25} />
          </span>
          <span>
            mori<span className="brand-period">.</span>
          </span>
        </Link>
        <button
          className="workspace-picker"
          onClick={() => setCreateWorkspace(true)}
        >
          <span className="workspace-icon">
            {(data?.tenant.name || "Mori")[0]}
          </span>
          <span>
            <strong>{data?.tenant.name || "Your workspace"}</strong>
            <small>{data?.tenant.role || "Business workspace"}</small>
          </span>
          <ChevronsUpDown size={15} />
        </button>
        {workspaces.length > 1 && (
          <select
            className="workspace-select"
            aria-label="Switch workspace"
            value={tenantId}
            onChange={(e) => {
              setTenantId(e.target.value);
              setData(null);
              setContactId(null); setNewContact(false); setNewOrder(false); setSearch(""); setPage("overview");
            }}
          >
            {workspaces.map((w) => (
              <option value={w.id} key={w.id}>
                {w.name} · {w.role}
              </option>
            ))}
          </select>
        )}
        <span className="nav-label">WORKSPACE</span>
        <nav>
          {nav.slice(0, 6).map((n) => (
            <button
              key={n.id}
              aria-label={n.label}
              className={`nav-item ${page === n.id ? "active" : ""}`}
              onClick={() => navigate(n.id)}
            >
              <n.icon size={18} />
              <span>{n.label}</span>
              {n.id === "inbox" &&
                !!data?.contacts.filter((c) => c.bot_state === "human")
                  .length && (
                  <span className="nav-count">
                    {
                      data.contacts.filter((c) => c.bot_state === "human")
                        .length
                    }
                  </span>
                )}
            </button>
          ))}
        </nav>
        <span className="nav-label">GROWTH & TOOLS</span>
        <nav>
          {nav.slice(6, 9).map((n) => (
            <button
              key={n.id}
              aria-label={n.label}
              className={`nav-item ${page === n.id ? "active" : ""}`}
              onClick={() => navigate(n.id)}
            >
              <n.icon size={18} />
              <span>{n.label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="assistant-note">
            <span className="assistant-note-icon">✧</span>
            <strong>A little help. A lot of growth.</strong>
            <p>Thoughtful automation, with your team always in control.</p>
            <button onClick={() => navigate("settings")}>
              Manage your assistant <Settings2 size={13} />
            </button>
          </div>
          <nav>
            {nav.slice(9).map((n) => (
              <button
                key={n.id}
                aria-label={n.label}
                className={`nav-item ${page === n.id ? "active" : ""}`}
                onClick={() => navigate(n.id)}
              >
                <n.icon size={18} />
                <span>{n.label}</span>
              </button>
            ))}
          </nav>
          <button className="user-card" aria-label="Sign out" onClick={async () => {
            setData(null); setTenantId(""); setSession(null);
            await supabase().auth.signOut(); router.replace("/sign-in");
          }}>
            <Avatar name={session?.user.user_metadata.full_name || session?.user.email || "Your account"} size="small" />
            <span><strong>{session?.user.user_metadata.full_name || session?.user.email?.split("@")[0] || "Your account"}</strong><small>{data?.tenant.role || "Signed in"}</small></span>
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
            <div className="global-search">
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
            </div>
            <span className="topbar-divider" />
            <Badge tone={connectivity === "online" ? "green" : "yellow"}>{connectivity === "online" ? "Live workspace" : "Offline cache"}</Badge>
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
            data && (
              <AppContext.Provider
                key={tenantId}
                value={{
                  data,
                  userId: session!.user.id,
                  busy,
                  mutate,
                  upload,
                  notify,
                  refresh,
                  openContact: setContactId,
                  openOrder,
                  navigate,
                }}
              >
                {page === "overview" && (
                  <Overview onAdd={() => setNewContact(true)} />
                )}
                {page === "calendar" && <CalendarView />}
                {page === "reports" && <ReportsView />}
                {page === "contacts" && (
                  <ContactsView onAdd={() => setNewContact(true)} />
                )}
                {page === "pipeline" && <PipelineView />}
                {page === "orders" && <OrdersView onAdd={() => openOrder()} />}
                {page === "inbox" && <InboxView />}
                {page === "ads" && <AdsView />}
                {page === "knowledge" && <KnowledgeView />}
                {page === "team" && <TeamView />}
                {page === "settings" && <SettingsView connectionNotice={facebookNotice} />}
                {selected && (
                  <ContactProfile key={selected.id}
                    contact={selected}
                    onClose={() => setContactId(null)}
                  />
                )}
                {newContact && (
                  <ContactForm onClose={() => setNewContact(false)} />
                )}
                {newOrder && (
                  <OrderForm
                    contactId={orderContact}
                    onClose={() => setNewOrder(false)}
                  />
                )}
              </AppContext.Provider>
            )
          )}
          {!data && !tenantId && !loading && !error && (
            <div className="welcome-empty">
              <Building2 size={38} />
              <h1>Your next chapter starts here.</h1>
              <p>
                Create a workspace to connect your conversations and customers.
              </p>
              <Button
                variant="primary"
                onClick={() => setCreateWorkspace(true)}
              >
                Create workspace
              </Button>
            </div>
          )}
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
      {createWorkspace && (
        <BusinessDialog
          onClose={() => setCreateWorkspace(false)}
          onSave={async (name, business_profile) => {
            const result = await request("workspaces", {
              method: "POST",
              body: JSON.stringify({ name, business_profile }),
            });
            setWorkspaces((current) => [...current, result]);
            setData(null); setContactId(null); setNewContact(false); setNewOrder(false);
            setPage("overview"); setSearch("");
            setTenantId(result.id);
            setCreateWorkspace(false);
            notify("Your workspace is ready.");
          }}
        />
      )}
    </div>
  );
}
