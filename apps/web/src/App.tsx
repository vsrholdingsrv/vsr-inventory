import { useState, useEffect } from 'react';
import Overview from './components/Overview';
import Scan from './components/Scan';
import PosTerminal from './components/PosTerminal';
import CommanderPull from './components/CommanderPull';
import InvoiceScan from './components/InvoiceScan';
import Stores from './components/Stores';
import Receive from './components/Receive';
import Ledger from './components/Ledger';
import CycleCount from './components/CycleCount';
import PriceBook from './components/PriceBook';
import Promotions from './components/Promotions';
import Fuel from './components/Fuel';
import Lottery from './components/Lottery';
import Ordering from './components/Ordering';
import DailyClose from './components/DailyClose';
import Billing from './components/Billing';

import Login, { User } from './components/Login';
import Accounts from './components/Accounts';
import Vendors from './components/Vendors';
import Inventory from './components/Inventory';
import Audit from './components/Audit';
import Imports from './components/Imports';
import SalesImport from './components/SalesImport';
import Reports from './components/Reports';
import Losses from './components/Losses';
import { request, selectStore, setCsrf, getStores, Store } from './api';
const TABS = [
  'Overview',
  'Inventory',
  'Vendors',
  'Sales imports',
  'Summary imports',
  'Audit',
  'Reports',
  'Losses',
  'Accounts',
  'Scan',
  'POS Terminal',
  'Commander Pull',
  'Invoice Scan',
  'Stores',
  'Receive',
  'Cycle Count',
  'Ledger',
  'Price Book',
  'Promotions',
  'Fuel',
  'Lottery',
  'Ordering',
  'Daily Close',
  'Billing',
] as const;

type Tab = (typeof TABS)[number];

export default function App() {
  const [tab, setTab] = useState<Tab>('Overview');
  const [user, setUser] = useState<User | null>(null),
    [loading, setLoading] = useState(true),
    [stores, setStores] = useState<Store[]>([]),
    [sid, setSid] = useState(''),
    [error, setError] = useState('');
  async function refreshStores() {
    const list = await getStores();
    setStores(list);
    setSid((previous) => {
      const id = list.some((s) => s.id === previous)
        ? previous
        : (list[0]?.id ?? '');
      selectStore(id);
      return id;
    });
  }
  async function load() {
    setLoading(true);
    setError('');
    try {
      const r = await request<{ user: User; csrfToken: string }>(
        '/api/auth/me',
      );
      setCsrf(r.csrfToken);
      setUser(r.user);
      await refreshStores();
    } catch (e) {
      setUser(null);
      if (!(e as Error).message.includes('401')) setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
    const expire = () => {
      setUser(null);
      selectStore('');
      setCsrf('');
    };
    window.addEventListener('session-expired', expire);
    return () => window.removeEventListener('session-expired', expire);
  }, []);
  if (loading)
    return (
      <div className="app">
        <p>Loading your workspace…</p>
      </div>
    );
  if (!user)
    return (
      <>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <Login onLogin={() => void load()} />
      </>
    );
  const owner = user.role === 'owner';
  const employeeTabs: Tab[] = [
    'Overview',
    'Scan',
    'Invoice Scan',
    'Receive',
    'Cycle Count',
    'Ledger',
    'Losses',
    'Accounts',
  ];
  const tabs = (
    owner
      ? TABS
      : user.role === 'manager'
        ? TABS.filter(
            (t) =>
              !['Inventory', 'Vendors', 'Stores', 'Billing', 'Audit'].includes(
                t,
              ),
          )
        : employeeTabs
  ).filter((t) => sid || ['Stores', 'Accounts'].includes(t));
  const current = tabs.includes(tab) ? tab : tabs[0];

  return (
    <div className="app">
      <header className="app-header">
        <h1>VSR Inventory</h1>
        <p>
          {owner
            ? 'Owner dashboard'
            : user.role === 'manager'
              ? 'Manager dashboard'
              : 'Employee dashboard'}{' '}
          · {user.name}
        </p>
        <div className="toolbar">
          <label>
            Store
            <select
              aria-label="Active store"
              value={sid}
              onChange={(e) => {
                setSid(e.target.value);
                selectStore(e.target.value);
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
            onClick={async () => {
              try {
                await request('/api/auth/logout', { method: 'POST' });
                setUser(null);
                selectStore('');
                setCsrf('');
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Sign out
          </button>
        </div>
        <p className="notice">
          Live Commander sales, POS price synchronization, and fuel
          synchronization are pending Verifone. Simulated sales are labeled
          separately.
        </p>
        {!sid && (
          <p>
            {owner
              ? 'Create your first store to begin.'
              : 'No stores assigned. Ask your owner for access.'}
          </p>
        )}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </header>

      <nav className="tabs" aria-label="Screens">
        {tabs.map((t) => (
          <button
            key={t}
            className={current === t ? 'active' : ''}
            onClick={() => setTab(t)}
            aria-current={current === t ? 'page' : undefined}
          >
            {t}
          </button>
        ))}
      </nav>

      <main key={sid}>
        {current === 'Inventory' && <Inventory />}
        {current === 'Vendors' && <Vendors />}
        {current === 'Sales imports' && <SalesImport />}
        {current === 'Summary imports' && <Imports />}
        {current === 'Audit' && <Audit />}
        {current === 'Reports' && <Reports />}
        {current === 'Losses' && <Losses />}
        {current === 'Accounts' && <Accounts user={user} />}
        {current === 'Overview' && <Overview owner={owner} />}
        {current === 'Scan' && <Scan owner={owner} />}
        {current === 'POS Terminal' && <PosTerminal />}
        {current === 'Commander Pull' && <CommanderPull />}
        {current === 'Invoice Scan' && <InvoiceScan />}
        {current === 'Stores' && (
          <Stores
            onChange={() =>
              void refreshStores().catch((e) => setError(e.message))
            }
          />
        )}
        {current === 'Receive' && <Receive />}
        {current === 'Cycle Count' && <CycleCount />}
        {current === 'Ledger' && <Ledger />}
        {current === 'Price Book' && <PriceBook />}
        {current === 'Promotions' && <Promotions />}
        {current === 'Fuel' && <Fuel />}
        {current === 'Lottery' && <Lottery />}
        {current === 'Ordering' && <Ordering owner={owner} />}
        {current === 'Daily Close' && <DailyClose />}
        {current === 'Billing' && <Billing />}
      </main>
    </div>
  );
}
