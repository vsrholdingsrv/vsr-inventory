import { useEffect, useState } from 'react';
import { request, saveText } from '../api';
interface Row {
  name: string;
  barcode: string;
  units: number;
  revenue_cents: number;
  cogs_cents: number;
  loss_units: number;
  loss_cost_cents: number;
  incomplete_sales: number;
  estimated_loss_rows: number;
}
interface Report {
  rows: Row[];
  totals: Row & { gross_profit_cents: number; after_loss_cents: number };
}
const money = (n: number) => `$${(n / 100).toFixed(2)}`;
const cell = (s: unknown) =>
  '"' +
  String(s)
    .replace(/^[=+@-]/, "'$&")
    .replace(/"/g, '""') +
  '"';
export default function Reports() {
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState(today.slice(0, 7) + '-01'),
    [to, setTo] = useState(today),
    [source, setSource] = useState('csv'),
    [data, setData] = useState<Report | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function load() {
    setBusy(true);
    setError('');
    setData(null);
    try {
      setData(
        await request<Report>(
          `/api/reports?from=${from}&to=${to}&source=${source}`,
        ),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  function exportCsv() {
    if (!data) return;
    saveText(
      'inventory-report.csv',
      [
        [
          'Product',
          'Barcode',
          'Units sold',
          'Revenue cents',
          'Cost of goods cents',
          'Loss units',
          'Loss cost cents',
        ],
        ...data.rows.map((r) => [
          r.name,
          r.barcode,
          r.units,
          r.revenue_cents,
          r.cogs_cents,
          r.loss_units,
          r.loss_cost_cents,
        ]),
      ]
        .map((r) => r.map(cell).join(','))
        .join('\r\n'),
      'text/csv',
    );
  }
  return (
    <>
      <h2>Profit and shrinkage reports</h2>
      <div className="card">
        <div className="grid two">
          <label>
            From (UTC)
            <input
              type="date"
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
                setData(null);
              }}
            />
          </label>
          <label>
            Through (UTC)
            <input
              type="date"
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                setData(null);
              }}
            />
          </label>
          <label>
            Sales source
            <select
              value={source}
              onChange={(e) => {
                setSource(e.target.value);
                setData(null);
              }}
            >
              <option value="csv">Imported sales</option>
              <option value="csv-summary">
                Summary imports (may estimate revenue)
              </option>
              <option value="simulated">Simulated POS</option>
              <option value="manual">Legacy/manual sales</option>
            </select>
          </label>
        </div>
        <button className="primary" disabled={busy} onClick={() => void load()}>
          Run report
        </button>
        <p className="muted">
          Gross profit is merchandise revenue minus recorded unit cost at sale.
          It excludes tax, operating expenses, fuel, and lottery. Inventory
          losses are shown for the same store and dates regardless of the
          selected sales source.
        </p>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {data && (
        <>
          <div className="grid two">
            {[
              ['Revenue', data.totals.revenue_cents],
              ['Cost of goods', data.totals.cogs_cents],
              ['Gross profit', data.totals.gross_profit_cents],
              ['Inventory loss', data.totals.loss_cost_cents],
              [
                'Gross profit after inventory loss',
                data.totals.after_loss_cents,
              ],
            ].map(([label, n]) => (
              <div className="card" key={label}>
                <span>{label}</span>
                <p className="stat">{money(Number(n))}</p>
              </div>
            ))}
          </div>
          {data.totals.incomplete_sales > 0 && (
            <p className="notice">
              {data.totals.incomplete_sales} historical sale rows lack revenue
              or cost. Profit for this selection is incomplete.
            </p>
          )}
          {data.totals.estimated_loss_rows > 0 && (
            <p className="notice">
              Some historical losses use current catalog cost because a cost
              snapshot was not recorded.
            </p>
          )}
          <div className="card">
            <button onClick={exportCsv}>Export CSV</button>
            <table>
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Sold</th>
                  <th>Revenue</th>
                  <th>Gross profit</th>
                  <th>Loss units</th>
                  <th>Loss cost</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.barcode}>
                    <td>{r.name}</td>
                    <td>{r.units}</td>
                    <td>{money(r.revenue_cents)}</td>
                    <td>{money(r.revenue_cents - r.cogs_cents)}</td>
                    <td>{r.loss_units}</td>
                    <td>{money(r.loss_cost_cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!data.rows.length && <p>No movements in this date range.</p>}
          </div>
        </>
      )}
    </>
  );
}
