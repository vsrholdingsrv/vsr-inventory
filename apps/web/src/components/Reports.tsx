import { useEffect, useState } from 'react';
import {
  getProfitReport,
  getStores,
  type AuthUser,
  type ProfitReport,
  type Store,
} from '../api';

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function iso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; // local calendar date
}

const PRESETS = [
  { label: 'Today', days: 0 },
  { label: 'Last 7 days', days: 6 },
  { label: 'Last 30 days', days: 29 },
] as const;

/**
 * Profit & shrinkage report (owner/manager). Revenue is what the
 * register actually rung up; per-product revenue is an estimate at
 * today's shelf price and is labeled that way.
 */
export default function Reports({ user }: { user: AuthUser }) {
  const [stores, setStores] = useState<Store[]>([]);
  const [storeId, setStoreId] = useState<string>('');
  const [preset, setPreset] = useState(2);
  const [includeSimulated, setIncludeSimulated] = useState(false);
  const [report, setReport] = useState<ProfitReport | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (user.role === 'owner') {
      getStores().then(setStores).catch(() => undefined);
    }
  }, [user.role]);

  useEffect(() => {
    const to = iso(new Date());
    const from = iso(
      new Date(Date.now() - PRESETS[preset].days * 24 * 60 * 60 * 1000),
    );
    setLoading(true);
    setError('');
    getProfitReport({
      storeId: user.role === 'owner' && storeId ? storeId : undefined,
      from,
      to,
        includeSimulated,
    })
      .then(setReport)
      .catch((err) =>
        setError(err instanceof Error ? err.message : 'Could not load report'),
      )
      .finally(() => setLoading(false));
  }, [preset, storeId, user.role, includeSimulated]);

  function downloadCsv() {
    if (!report) return;
    const lines = [
      `VSR Inventory profit report,${report.from} to ${report.to}`,
      `Revenue,${money(report.revenueCents)}`,
      `Transactions,${report.transactions}`,
      `Units sold,${report.unitsSold}`,
      `Cost of goods sold,${money(report.cogsCents)}`,
      `Gross profit,${money(report.grossProfitCents)}`,
      `Gross margin %,${report.grossMarginPct ?? ''}`,
      `Shrinkage/waste/damage/expired value,${money(report.lossValueCents)}`,
      `Inventory value at cost,${money(report.inventoryValueCents)}`,
      '',
      'Product,Barcode,Units sold,Revenue (est),COGS,Profit (est)',
      ...report.byProduct.map((p) =>
        [
          `"${p.name.replace(/^[\s]*[=+@-]/, "'$&").replace(/"/g, '""')}"`,
          p.barcode,
          p.unitsSold,
          (p.revenueEstCents / 100).toFixed(2),
          (p.cogsCents / 100).toFixed(2),
          (p.profitEstCents / 100).toFixed(2),
        ].join(','),
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `vsr-profit-${report.from}-to-${report.to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Profit &amp; shrinkage</h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {PRESETS.map((p, i) => (
            <button
              key={p.label}
              className={preset === i ? 'primary' : 'secondary'}
              onClick={() => setPreset(i)}
            >
              {p.label}
            </button>
          ))}
          {user.role === 'owner' && (
            <select
              value={storeId}
              onChange={(e) => setStoreId(e.target.value)}
              style={{ width: 'auto' }}
              aria-label="Store"
            >
              <option value="">All stores</option>
              {stores.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.city ? ` — ${s.city}` : ''}
                </option>
              ))}
            </select>
          )}
          <label className="muted"><input type="checkbox" checked={includeSimulated} onChange={(e) => setIncludeSimulated(e.target.checked)} /> Include simulated Commander transactions</label><button className="secondary" onClick={downloadCsv} disabled={!report}>
            Download CSV
          </button>
        </div>
        <p className="muted">{includeSimulated ? "Including simulated Commander transactions (simulated data)." : "Simulated Commander transactions are excluded."}</p>{error && <p className="error">{error}</p>}
        {loading && <p className="muted">Loading…</p>}
      </div>

      {report && !loading && (
        <>
          <div className="grid two">
            <div className="card">
              <span className="muted">Revenue rung up</span>
              <p className="stat">{money(report.revenueCents)}</p>
              <span className="muted">
                {report.transactions} transactions · {report.unitsSold} units
              </span>
            </div>
            <div className="card">
              <span className="muted">Gross profit</span>
              <p className="stat">{money(report.grossProfitCents)}</p>
              <span className="muted">
                COGS {money(report.cogsCents)}
                {report.grossMarginPct !== null &&
                  ` · ${report.grossMarginPct}% margin`}
              </span>
            </div>
            <div className="card">
              <span className="muted">Shrinkage, waste, damage, expired</span>
              <p className="stat">{money(report.lossValueCents)}</p>
              <span className="muted">
                {report.lossUnits} units at cost · {report.returnUnits} returned
              </span>
            </div>
            <div className="card">
              <span className="muted">Inventory value (cost)</span>
              <p className="stat">{money(report.inventoryValueCents)}</p>
              <span className="muted">
                {report.inventoryUnits} units
                {report.turnover !== null &&
                  ` · turnover ${report.turnover}× this period (est.)`}
              </span>
            </div>
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>Losses by type</h3>
            <table>
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Units</th>
                  <th>Value at cost</th>
                </tr>
              </thead>
              <tbody>
                {report.lossByType.map((l) => (
                  <tr key={l.type}>
                    <td style={{ textTransform: 'capitalize' }}>{l.type}</td>
                    <td>{l.units}</td>
                    <td>{money(l.valueCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>Top products by profit</h3>
            <p className="muted">
              Per-product revenue is estimated at today's shelf price.
            </p>
            {report.byProduct.length === 0 && (
              <p className="muted">No sales in this period yet.</p>
            )}
            {report.byProduct.length > 0 && (
              <table>
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Units sold</th>
                    <th>Revenue (est.)</th>
                    <th>COGS</th>
                    <th>Profit (est.)</th>
                  </tr>
                </thead>
                <tbody>
                  {report.byProduct.map((p) => (
                    <tr key={p.productId}>
                      <td>{p.name}</td>
                      <td>{p.unitsSold}</td>
                      <td>{money(p.revenueEstCents)}</td>
                      <td>{money(p.cogsCents)}</td>
                      <td>{money(p.profitEstCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </div>
  );
}
