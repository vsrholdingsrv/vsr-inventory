import { useEffect, useState } from 'react';
import { request, activeStore, saveText } from '../api';
interface Preview {
  ready: number;
  duplicates: number;
  errors: number;
  rows: {
    row: number;
    name: string;
    barcode: string;
    qty: number;
    priceCents: number;
    status: string;
    error: string;
  }[];
}
export default function SalesImport() {
  const [csv, setCsv] = useState(''),
    [preview, setPreview] = useState<Preview | null>(null),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false),
    [history, setHistory] = useState<
      { id: string; row_count: number; created_at: string }[]
    >([]);
  const template =
    'transaction_id,line_id,barcode,quantity,unit_price,timestamp\nSALE-001,1,049000050103,2,1.99,2026-12-12T12:00:00-05:00\n';
  async function load() {
    setHistory(await request('/api/sales/imports'));
  }
  useEffect(() => {
    void load().catch((e) => setError(e.message));
  }, []);
  async function check() {
    setBusy(true);
    setError('');
    setMessage('');
    setPreview(null);
    try {
      setPreview(
        await request<Preview>('/api/sales/import/preview', {
          method: 'POST',
          body: JSON.stringify({ storeId: activeStore(), csv }),
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function confirm() {
    setBusy(true);
    setError('');
    try {
      const r = await request<{ imported: number; duplicates: number }>(
        '/api/sales/import/confirm',
        {
          method: 'POST',
          body: JSON.stringify({
            storeId: activeStore(),
            csv,
            confirmed: true,
          }),
        },
      );
      setMessage(
        `${r.imported} sale lines imported; ${r.duplicates} duplicates skipped.`,
      );
      setPreview(null);
      setCsv('');
      await load();
    } catch (e) {
      setError((e as Error).message);
      setPreview(null);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h2>CSV sales imports</h2>
      <div className="card">
        <p>
          Import completed sales using stable transaction and line IDs. Unit
          price is the final price per unit after discounts, excluding tax. Use
          ISO timestamps with a timezone. Returns, fuel sales, and negative
          quantities are not accepted by this merchandise import.
        </p>
        <button
          onClick={() => saveText('sales-template.csv', template, 'text/csv')}
        >
          Download template
        </button>
        <label>
          Choose CSV (maximum 2 MB / 5,000 rows)
          <input
            type="file"
            accept=".csv,text/csv"
            disabled={busy}
            onChange={async (e) => {
              setPreview(null);
              setMessage('');
              const f = e.target.files?.[0];
              if (!f) return;
              if (f.size > 2_000_000) {
                setError('File exceeds 2 MB');
                return;
              }
              setError('');
              setCsv(await f.text());
            }}
          />
        </label>
        <label>
          CSV contents
          <textarea
            rows={8}
            value={csv}
            disabled={busy}
            onChange={(e) => {
              setCsv(e.target.value);
              setPreview(null);
            }}
          />
        </label>
        <button
          className="primary"
          disabled={busy || !csv}
          onClick={() => void check()}
        >
          Preview import
        </button>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {preview && (
        <div className="card">
          <h3>Review before posting</h3>
          <p>
            {preview.ready} ready · {preview.duplicates} duplicates ·{' '}
            {preview.errors} errors
          </p>
          <table>
            <thead>
              <tr>
                <th>Row</th>
                <th>Product / UPC</th>
                <th>Qty</th>
                <th>Unit price</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((r) => (
                <tr key={r.row}>
                  <td>{r.row}</td>
                  <td>{r.name || r.barcode}</td>
                  <td>{r.qty}</td>
                  <td>${(r.priceCents / 100).toFixed(2)}</td>
                  <td>{r.error || r.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <button
            className="primary"
            disabled={busy || preview.errors > 0 || preview.ready === 0}
            onClick={() => void confirm()}
          >
            Confirm and post {preview.ready} sale lines
          </button>
          <p>
            No rows post if validation fails. Stock and duplicates are checked
            again at confirmation.
          </p>
        </div>
      )}
      <div className="card">
        <h3>Import history</h3>
        {history.length ? (
          history.map((h) => (
            <p key={h.id}>
              {new Date(h.created_at).toLocaleString()} — {h.row_count} lines
            </p>
          ))
        ) : (
          <p>No imports at this store yet.</p>
        )}
      </div>
    </>
  );
}
