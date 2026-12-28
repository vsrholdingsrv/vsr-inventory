import { useEffect, useState } from "react";
import Overview from "./components/Overview"
import { Logo } from "./components/Logo";
import Scan from "./components/Scan";
import PosTerminal from "./components/PosTerminal";
import CommanderPull from "./components/CommanderPull";
import InvoiceScan from "./components/InvoiceScan";
import Stores from "./components/Stores";
import Receive from "./components/Receive";
import Ledger from "./components/Ledger";
import CycleCount from "./components/CycleCount";
import PriceBook from "./components/PriceBook";
import Promotions from "./components/Promotions";
import Fuel from "./components/Fuel";
import Lottery from "./components/Lottery";
import Ordering from "./components/Ordering";
import DailyClose from "./components/DailyClose";
import Billing from "./components/Billing";
import Login from "./components/Login";
import Users from "./components/Users";
import Leads from "./components/Leads";
import Audit from "./components/Audit";
import Reports from "./components/Reports";
import Imports from "./components/Imports";
import {
  getMe,
  logout,
  onUnauthorized,
  type AuthUser,
  getStores,
  selectStore,
  type Store,
} from "./api";

const TABS = [
  "Overview",
  "Scan",
  "POS Terminal",
  "Commander Pull",
  "Invoice Scan",
  "Stores",
  "Receive",
  "Cycle Count",
  "Ledger",
  "Price Book",
  "Promotions",
  "Fuel",
  "Lottery",
  "Ordering",
  "Daily Close",
  "Reports",
  "Imports",
  "Billing",
  "Users",
  "Audit",
  "Leads",
] as const;

type Tab = (typeof TABS)[number];

/** Owner-only tabs: store admin, billing, users, activity log. */
const NAV_GROUPS: { label: string; tabs: Tab[] }[] = [{ label: "Overview", tabs: ["Overview", "Reports"] }, { label: "Inventory", tabs: ["Scan", "Receive", "Ordering", "Price Book", "Invoice Scan", "Cycle Count", "Lottery", "Fuel"] }, { label: "Sales", tabs: ["POS Terminal", "Daily Close", "Promotions"] }, { label: "Back office", tabs: ["Ledger", "Commander Pull", "Stores", "Imports", "Billing"] }, { label: "Admin", tabs: ["Users", "Audit", "Leads"] }];

const OWNER_ONLY_TABS: ReadonlySet<Tab> = new Set([
  "Stores",
  "Billing",
  "Users",
  "Audit",
  "Leads",
]);

/** Manager-or-owner tabs: price-book pull/push. Employees never see them. */
const MANAGER_TABS: ReadonlySet<Tab> = new Set([
  "Commander Pull",
  "Price Book",
  "Reports",
  "Imports",
]);

export default function App() {
  const [tab, setTab] = useState<Tab>("Overview");
  const [user, setUser] = useState<AuthUser | null>(null);
  const [checking, setChecking] = useState(true);
  const [stores, setStores] = useState<Store[]>([]),
    [storeId, setStoreId] = useState(""),
    [storeError, setStoreError] = useState("");
  const [refreshingStores, setRefreshingStores] = useState(false);
  useEffect(() => {
    let cancelled = false;
    selectStore("");
    setStoreId("");
    setStores([]);
    setStoreError("");
    if (!user) return;
    getStores()
      .then((s) => {
        if (cancelled) return;
        setStores(s);
        const returned = new URLSearchParams(window.location.search).get("billing");
        const id = s.find(store => store.id === returned)?.id ?? s[0]?.id ?? "";
        if (returned && id === returned) {
          setTab("Billing");
          window.history.replaceState({}, "", window.location.pathname);
        }
        selectStore(id);
        setStoreId(id);
      })
      .catch((e) => {
        if (!cancelled) setStoreError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  useEffect(() => {
    onUnauthorized(() => setUser(null));
    getMe()
      .then((me) => setUser(me))
      .finally(() => setChecking(false));
  }, []);

  async function refreshStores() {
    if (refreshingStores) return;
    setRefreshingStores(true);
    try {
      const refreshed = await getStores();
      setStores(refreshed);
      setStoreError("");
      const id = refreshed.some((store) => store.id === storeId)
        ? storeId
        : (refreshed[0]?.id ?? "");
      selectStore(id);
      setStoreId(id);
    } catch (e) {
      setStoreError(
        e instanceof Error ? e.message : "Could not refresh stores",
      );
    } finally {
      setRefreshingStores(false);
    }
  }

  if (checking) {
    return (
      <div className="login-wrap">
        <p className="muted">Loading VSR Inventory…</p>
      </div>
    );
  }

  // A reset/invite link always lands on the set-password screen,
  // even if someone is already signed in on this device.
  const linkParams = new URLSearchParams(window.location.search);
  if (!user || linkParams.has("reset") || linkParams.has("invite")) {
    return <Login onSignedIn={setUser} />;
  }

  const visibleTabs = TABS.filter((t) => {
    if (t === "Leads") return Boolean(user.isPlatformAdmin);
    if (user.role === "owner") return true;
    if (OWNER_ONLY_TABS.has(t)) return false;
    if (MANAGER_TABS.has(t)) return user.role === "manager";
    return true;
  });
  const activeTab = visibleTabs.includes(tab) ? tab : "Overview";

  async function signOut() {
    await logout();
    setUser(null);
    setTab("Overview");
  }

  return (
    <div className="app">
      <header className="app-header header-row">
        <div>
          <h1><Logo /></h1>
          <p>
            Ledger-based inventory for Verifone Commander convenience stores.
          </p>
        </div>
        <div className="user-chip">
          <label>
            Active store{" "}
            <select
              aria-label="Active store"
              value={storeId}
              onChange={(e) => {
                selectStore(e.target.value);
                setStoreId(e.target.value);
              }}
            >
              {stores.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="secondary"
            disabled={refreshingStores}
            onClick={refreshStores}
          >
            {refreshingStores ? "Refreshing..." : "Refresh stores"}
          </button>
          <span>
            {user.name} · <span className="badge">{user.role}</span>
          </span>
          <button className="secondary" onClick={signOut}>
            Sign out
          </button>
        </div>
      </header>

      <div className="app-body"><nav className="tabs sidebar" aria-label="Screens">
        {NAV_GROUPS.map((g) => { const tabs = g.tabs.filter((t) => visibleTabs.includes(t)); if (!tabs.length) return null; return (<div key={g.label} className="nav-group"><span className="nav-group-label">{g.label}</span>{tabs.map((t) => (<button key={t} className={activeTab === t ? "active" : ""} onClick={() => setTab(t)} aria-current={activeTab === t ? "page" : undefined}>{t}</button>))}</div>); })}
      <a className="support-link" href="mailto:vsrholdingsrv@gmail.com">Support: vsrholdingsrv@gmail.com</a></nav><div className="app-content">

      {storeError && <p className="error">{storeError}</p>}
      <p className="notice">
        Live Verifone sales, register price updates and fuel synchronization are
        pending. Reports and daily close exclude simulated Commander transactions by default (Reports has a toggle to include them).
      </p>
      <main key={storeId}>
        {activeTab === "Overview" && <Overview user={user} storeName={stores.find((s) => s.id === storeId)?.name ?? "the selected store"} onNavigate={(t) => setTab(t as Tab)} availableTabs={visibleTabs} storeNames={stores.map((s) => s.name)} />}
        {activeTab === "Scan" && <Scan storeName={stores.find((s) => s.id === storeId)?.name ?? "the selected store"} />}
        {activeTab === "POS Terminal" && <PosTerminal />}
        {activeTab === "Commander Pull" && <CommanderPull />}
        {activeTab === "Invoice Scan" && <InvoiceScan />}
        {activeTab === "Stores" && <Stores />}
        {activeTab === "Receive" && <Receive />}
        {activeTab === "Cycle Count" && <CycleCount />}
        {activeTab === "Ledger" && <Ledger />}
        {activeTab === "Price Book" && <PriceBook />}
        {activeTab === "Promotions" && <Promotions />}
        {activeTab === "Fuel" && <Fuel />}
        {activeTab === "Lottery" && <Lottery />}
        {activeTab === "Ordering" && <Ordering />}
        {activeTab === "Daily Close" && <DailyClose />}
        {activeTab === "Reports" && <Reports user={user} />}
        {activeTab === "Imports" && <Imports user={user} />}
        {activeTab === "Billing" && <Billing />}
        {activeTab === "Users" && <Users user={user} />}
        {activeTab === "Leads" && <Leads />}
        {activeTab === "Audit" && <Audit />}
      </main></div></div>
    </div>
  );
}
