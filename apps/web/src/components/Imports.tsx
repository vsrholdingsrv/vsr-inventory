import { useEffect, useState } from 'react';
import {
  confirmSalesImport,
  getStores,
  listSalesImports,
  previewSalesImport,
  type AuthUser,
  type ColumnMapping,
  type ImportPreview,
  type SalesImport,
  type Store,
} from '../api';

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

const STATUS_LABEL: Record<string, string> = {
  posted: 'Will post',
  unmatched: 'No catalog match',
  insufficient_stock: 'Over on-hand',
  invalid: 'Unreadable row',
};

const MAPPING_FIELDS: { key: keyof ColumnMapping; label: string; required: boolean }[] = [
  { key: 'barcode', label: 'UPC / barcode column', required: true },
  { key: 'qty', label: 'Quantity sold column', required: true },
  { key: 'unitPrice', label: 'Unit price column', required: false },
  { key: 'lineTotal', label: 'Line total column', required: false },
  { key: 'name', label: 'Item name column', required: false },
];

/**
 * CSV sales imports (owner/manager): the bridge until live Commander
 * sync. Upload the store's sales report, check the preview, confirm.
 * Blocked lines (unknown UPC, over on-hand) never post and are listed
 * with the reason; the same file can never be imported twice.
 */
export default function Imports({ user }: { user: AuthUser }) {
  const [stores, setStores] = useState<Store[]>([]);
  const [storeId, setStoreId] = useState('');
  const [filename, setFilename] = useState('');
  const [csvText, setCsvText] = useState('');
  const [mapping, setMapping] = useState<Partial<ColumnMapping>>({});
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [past, setPast] = useState<SalesImport[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getStores()
      .then((s) => {
        setStores(s);
        if (s.length > 0) setStoreId(user.storeId ?? s[0].id);
      })
      .catch(() => undefined);
  }, [user.storeId]);

  useEffect(() => {
    listSalesImports(storeId || undefined)
      .then(setPast)
      .catch(() => undefined);
  }, [storeId, notice]);

  async function runPreview(text: string, map: Partial<ColumnMapping>) {
    if (!storeId || !text) return;
    setBusy(true);
    setError('');
    try {
      const p = await previewSalesImport({ storeId, csvText: text, mapping: map });
      setPreview(p);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Preview failed');
    } finally {
      setBusy(false);
    }
  }

  async function onFile(file: File) {
    const text = await file.text();
    setFilename(file.name);
    setCsvText(text);
    setMapping({});
    setNotice('');
    await runPreview(text, {});
  }

  async function onMappingChange(key: keyof ColumnMapping, value: string) {
    const next = { ...mapping, [key]: value || null };
    setMapping(next);
    await runPreview(csvText, next);
  }

  async function confirm() {
    setBusy(true);
    setError('');
    try {
      const result = await confirmSalesImport({
        storeId,
        filename,
        csvText,
        mapping,
      });
      setNotice(
        `Imported ${filename}: ${result.summary.postedCount} lines posted (${result.summary.totalUnits} units, ${money(result.summary.totalCents)}${result.summary.revenueEstimated ? ' estimated revenue' : ''}), ${result.summary.blockedCount} blocked.`,
      );
      setPreview(null);
      setCsvText('');
      setFilename('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed');
    } finally {
      setBusy(false);
    }
  }

  const effectiveMapping: ColumnMapping = {
    barcode: null,
    qty: null,
    unitPrice: null,
    lineTotal: null,
    name: null,
    ...(preview?.mapping ?? {}),
    ...mapping,
  };

  return (
    <div>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Import sales from CSV</h2>
        <p className="muted">
          Until live Commander sync is certified, export the sales report
          from the register back office and upload it here. You review a
          preview first — nothing posts until you confirm, blocked lines
          are listed with reasons, and the same file can never be
          imported twice for a store.
        </p>
<p className="muted">Overlap protection: imports whose dates or transaction IDs overlap an earlier import for the same store are blocked (in addition to duplicate-file rejection), so overlapping exports cannot double-count sales.</p>
        <div className="grid two">
          <div className="field">
            <label htmlFor="import-store">Store</label>
            <select
              id="import-store"
              value={storeId}
              onChange={(e) => {
                setStoreId(e.target.value);
                setPreview(null);
              }}
              disabled={user.role === 'manager'}
            >
              {stores.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.city ? ` — ${s.city}` : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="import-file">Sales report (.csv)</label>
            <input
              id="import-file"
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void onFile(f);
              }}
            />
          </div>
        </div>
        {error && <p className="error">{error}</p>}
        {notice && <p className="notice">{notice}</p>}
        {busy && <p className="muted">Working…</p>}
      </div>

      {preview && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Preview — {filename}</h3>
          {preview.fatal && <p className="error">{preview.fatal}</p>}
          {preview.overlap && <p className="error" role="alert"><strong>Overlap protection blocked this import:</strong> {preview.overlap.message} Confirm is disabled - nothing was imported. Export a non-overlapping date range for this store and try again.</p>} {preview.duplicateFile && (
            <p className="error">
              This exact file was already imported for this store (
              {preview.duplicateFile.filename},{' '}
              {new Date(preview.duplicateFile.createdAt).toLocaleDateString()}).
              It cannot be imported again.
            </p>
          )}
          <div className="grid two">
            {MAPPING_FIELDS.map(({ key, label, required }) => (
              <div className="field" key={key}>
                <label htmlFor={`map-${key}`}>
                  {label}
                  {required ? ' *' : ''}
                </label>
                <select
                  id={`map-${key}`}
                  value={effectiveMapping[key] ?? ''}
                  onChange={(e) => void onMappingChange(key, e.target.value)}
                >
                  <option value="">— none —</option>
                  {preview.headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
          {preview.summary && (
            <p>
              <strong>{preview.summary.postedCount} lines will post</strong> (
              {preview.summary.totalUnits} units,{' '}
              {money(preview.summary.totalCents)}
              {preview.summary.revenueEstimated
                ? ' estimated at shelf price — the file has no prices'
                : ' from file totals'}
              ), {preview.summary.blockedCount} blocked.
            </p>
          )}
          {preview.lines.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>UPC</th>
                  <th>Item</th>
                  <th>Qty sold</th>
                  <th>On hand</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {preview.lines.map((l, i) => (
                  <tr key={`${l.barcode}-${i}`}>
                    <td>{l.barcode || '—'}</td>
                    <td>{l.productName ?? l.name ?? '—'}</td>
                    <td>{l.qty}</td>
                    <td>{l.onHand ?? '—'}</td>
                    <td>
                      <span
                        className={
                          l.status === 'posted' ? 'badge new' : 'badge no-match'
                        }
                      >
                        {STATUS_LABEL[l.status]}
                      </span>
                      {l.detail && <div className="muted">{l.detail}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p style={{ marginTop: 12 }}>
            <button
              className="primary"
              onClick={() => void confirm()}
              disabled={
                busy ||
                !!preview.fatal ||
                !!Boolean(preview.duplicateFile) || Boolean(preview.overlap) ||
                !preview.summary ||
                preview.summary.postedCount === 0
              }
            >
              Confirm import
            </button>{' '}
            <button
              className="secondary"
              onClick={() => {
                setPreview(null);
                setCsvText('');
                setFilename('');
              }}
            >
              Cancel
            </button>
          </p>
        </div>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Past imports</h3>
        {past.length === 0 && <p className="muted">No CSV imports yet.</p>}
        {past.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>File</th>
                <th>Store</th>
                <th>Posted</th>
                <th>Blocked</th>
                <th>Units</th>
                <th>Revenue</th>
              </tr>
            </thead>
            <tbody>
              {past.map((i) => (
                <tr key={i.id}>
                  <td>{new Date(i.createdAt).toLocaleString()}</td>
                  <td>{i.filename}</td>
                  <td>{i.storeName}</td>
                  <td>{i.postedCount}</td>
                  <td>{i.blockedCount}</td>
                  <td>{i.totalUnits}</td>
                  <td>
                    {money(i.totalCents)}
                    {i.revenueEstimated ? ' (est.)' : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
