import { useCallback, useEffect, useState } from 'react';
import {
  getOverviewTotals,
  getProducts,
  getProfitReport,
  activeStore,
  restockAllToPar,
  type AuthUser,
  type OverviewTotals,
  type Product,
  type ProfitReport,
} from '../api';
import AddProductForm from './AddProductForm';

function money(n: number): string {
  return `$${n.toFixed(2)}`;
}

export default function Overview({ user, storeName, storeNames, onNavigate, availableTabs }: { user: AuthUser; storeName?: string; storeNames?: string[]; onNavigate?: (tab: string) => void; availableTabs?: string[] }) {
  const seesMoney = user.role !== 'employee';
  const [today, setToday] = useState<ProfitReport | null>(null);
  const [todayExclSim, setTodayExclSim] = useState<ProfitReport | null>(null);
  const [week, setWeek] = useState<ProfitReport | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [totals, setTotals] = useState<OverviewTotals | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [restocking, setRestocking] = useState(false);
  const [showAddProduct, setShowAddProduct] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ps, t] = await Promise.all([getProducts(), getOverviewTotals()]);
      setProducts(ps);
      setTotals(t);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load overview.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Owner/manager money strip: today + last 7 days. Employees never
  // fetch it (the endpoint refuses them anyway).
  useEffect(() => {
    if (!seesMoney) return;
    const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const to = iso(new Date());
    getProfitReport({ from: to, to, storeId:activeStore() || undefined, includeSimulated: true }).then(setToday).catch(() => undefined);
    getProfitReport({ from: to, to, storeId:activeStore() || undefined }).then(setTodayExclSim).catch(() => undefined);
    getProfitReport({
      from: iso(new Date(Date.now() - 6 * 24 * 60 * 60 * 1000)),
      storeId:activeStore() || undefined,
      to,
        includeSimulated: true,
    })
      .then(setWeek)
      .catch(() => undefined);
  }, [seesMoney]);

  // Low/out is judged against par (the reorder target), not reorderPoint:
  // the backend has no per-product reorder_point column yet, so
  // reorderPoint is always 0 and `onHand <= reorderPoint` was never true
  // for in-stock items — low-stock alerts never fired.
  const low = products.filter((p) => p.onHand > 0 && p.par > 0 && p.onHand < p.par);
  const out = products.filter((p) => p.onHand <= 0 && p.par > 0);
  const notStocked = products.filter((p) => p.par <= 0);

  async function handleRestockAll() {
    setRestocking(true);
    setError(null);
    try {
      const updated = await restockAllToPar();
      setProducts(updated);
      const t = await getOverviewTotals();
      setTotals(t);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Restock failed.');
    } finally {
      setRestocking(false);
    }
  }

  if (loading) return <p>Loading stock board…</p>;

  return (
    <div>
      {error && <p className="error">{error}</p>}

      {seesMoney && today && week && (
        <div className="grid two">
          <div className="card">
            <span className="muted">
              Today — selected store
            </span>
            <p className="stat">${(today.revenueCents / 100).toFixed(2)}</p>
            <span className="muted">
              revenue · ${(today.grossProfitCents / 100).toFixed(2)} gross
              profit · {today.transactions} transactions
          {todayExclSim && today.transactions > todayExclSim.transactions ? (
            <span className="muted">Includes simulated Commander/POS sales (simulated data): ${((today.revenueCents - todayExclSim.revenueCents) / 100).toFixed(2)} in {today.transactions - todayExclSim.transactions} transactions. Matches Reports with simulated data included.</span>
          ) : (
            <span className="muted">Includes simulated Commander/POS sales (simulated data) when present, matching Reports with simulated data included.</span>
          )}
            </span>
          </div>
          <div className="card">
            <span className="muted">Last 7 days</span>
            <p className="stat">${(week.grossProfitCents / 100).toFixed(2)}</p>
            <span className="muted">
              gross profit · ${(week.lossValueCents / 100).toFixed(2)} lost to
              shrinkage/waste
            </span>
          </div>
        </div>
      )}
      {!seesMoney && (
        <p className="notice">
          You're signed in for your store. Stock alerts below are what
          needs attention today.
        </p>
      )}

      <div className="grid two">
        <div className="card">
          <span className="muted">Total units on hand</span>
          <p className="stat">{totals?.totalUnits ?? products.reduce((s, p) => s + p.onHand, 0)}</p>
        </div>
        <div className="card dashboard-extras">
<h2>Quick actions</h2>
<div className="quick-actions">
<button className="primary" onClick={() => setShowAddProduct(true)}>Add product</button>
{(!availableTabs || availableTabs.includes('Receive')) && <button className="secondary" onClick={() => onNavigate?.('Receive')}>Receive</button>}
{(!availableTabs || availableTabs.includes('POS Terminal')) && <button className="secondary" onClick={() => onNavigate?.('POS Terminal')}>POS</button>}
{(!availableTabs || availableTabs.includes('Cycle Count')) && <button className="secondary" onClick={() => onNavigate?.('Cycle Count')}>Count</button>}
</div>
<h2>Stock health</h2>
{(() => { const total = Math.max(products.length, 1); const outCount = products.filter((p) => p.onHand <= 0).length; const lowCount = products.filter((p) => p.onHand > 0 && p.onHand < (p.par ?? p.reorderPoint)).length; const healthy = Math.max(products.length - outCount - lowCount, 0); const bars = [{ label: 'Healthy stock', value: healthy, cls: 'bar-healthy' }, { label: 'Low stock', value: lowCount, cls: 'bar-low' }, { label: 'Out of stock', value: outCount, cls: 'bar-out' }]; return (<div className="stock-chart" role="img" aria-label="Stock health chart">{bars.map((b) => (<div className="chart-row" key={b.label}><span>{b.label}</span><div className="chart-track"><div className={`chart-fill ${b.cls}`} style={{ width: `${Math.round((b.value / total) * 100)}%` }} /></div><strong>{b.value}</strong></div>))}</div>); })()}
<h2>Alerts</h2>
{products.some((p) => p.onHand < (p.par ?? p.reorderPoint)) ? (<ul className="alerts-list">{products.filter((p) => p.onHand <= 0).slice(0, 5).map((p) => <li key={`out-${p.id}`} className="alert-out">Out of stock: {p.name}</li>)}{products.filter((p) => p.onHand > 0 && p.onHand < (p.par ?? p.reorderPoint)).slice(0, 5).map((p) => <li key={`low-${p.id}`} className="alert-low">Low stock: {p.name} ({p.onHand} left)</li>)}</ul>) : <p className="muted">No stock alerts right now.</p>}
</div>
{seesMoney && (
          <>
            <div className="card">
              <span className="muted">Inventory value (cost)</span>
              <p className="stat">{money(totals?.totalCostValue ?? 0)}</p>
            </div>
            <div className="card">
              <span className="muted">Inventory value (retail)</span>
              <p className="stat">{money(totals?.totalRetailValue ?? 0)}</p>
            </div>
          </>
        )}
        <div className="card">
          <span className="muted">Low / out of stock (stocked, par &gt; 0)</span>
          <p className="stat">
            <span className="alert-low">{totals?.lowStockCount ?? low.length} low</span>
            {' / '}
            <span className="alert-out">{totals?.outOfStockCount ?? out.length} out</span>
            <span className="muted"> · {totals?.notStockedCount ?? notStocked.length} not stocked / unconfigured (par 0)</span>
          </p>
        </div>
      </div>

      <div className="card">
        {seesMoney && (
          <>
            <button className="primary" onClick={() => void handleRestockAll()} disabled={restocking}>
              {restocking ? 'Restocking…' : 'Restock all to par'}
            </button>
            <p className="muted">Brings every product up to its par level (demo restock).</p>
          </>
        )}
        <button className="secondary" onClick={() => setShowAddProduct((v) => !v)}>
          {showAddProduct ? 'Hide add product' : '+ Add product'}
        </button>
      </div>

      {showAddProduct && (
        <AddProductForm storeName={storeName} storeNames={storeNames}
          onAdded={(p) => {
            setShowAddProduct(false);
            setProducts((ps) => [...ps, p]);
            setError(null);
          }}
          onCancel={() => setShowAddProduct(false)}
        />
      )}

      {(low.length > 0 || out.length > 0) && (
        <div className="card">
          <h2>Alerts</h2>
          {out.map((p) => (
            <p key={p.id} className="alert-out">
              OUT — {p.name} ({p.barcode}): 0 on hand, par {p.par}
            </p>
          ))}
          {low.map((p) => (
            <p key={p.id} className="alert-low">
              LOW — {p.name} ({p.barcode}): {p.onHand} on hand, par {p.par}
            </p>
          ))}
        </div>
      )}

      <div className="card">
        <h2>Stock board</h2>
        <table>
          <thead>
            <tr>
              <th>Product</th>
              <th>Barcode</th>
              <th>On hand</th>
              <th>Par</th>
              <th>Price</th>
              {seesMoney && <th>Cost</th>}
              <th>Location</th>
            </tr>
          </thead>
          <tbody>
            {products.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td>{p.barcode}</td>
                <td className={p.onHand <= 0 ? 'alert-out' : p.onHand <= p.reorderPoint ? 'alert-low' : ''}>
                  {p.onHand}
                </td>
                <td>{p.par}</td>
                <td>{money(p.price)}</td>
                {seesMoney && <td>{money(p.cost)}</td>}
                <td>{p.location || "Not assigned"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {products.length === 0 && <p className="muted">No products yet — pull the Commander price book first.</p>}
      </div>
    </div>
  );
}
