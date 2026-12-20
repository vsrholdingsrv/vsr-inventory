import { useEffect, useState } from 'react';
import { createStore, getStores, updateStore, type Store } from '../api';

/** Four-store rollout. Pricing % drives the auto price preview: markup price = cost × (1 + markup); gross margin price = cost / (1 - margin). */
const DEMO_COST = 1.0;

export default function Stores() {
  const [stores, setStores] = useState<Store[]>([]);
  const [margins, setMargins] = useState<Record<string, number>>({});
  const [methods, setMethods] = useState<Record<string, Store["pricingMethod"]>>({});
  const [newStore, setNewStore] = useState({ name: "", code: "", city: "", pricingMethod: "markup" as Store["pricingMethod"], pricingPct: 30 });
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const ss = await getStores();
        setStores(ss);
        setMargins(Object.fromEntries(ss.map((s) => [s.id, s.marginPct]))); setMethods(Object.fromEntries(ss.map((s) => [s.id, s.pricingMethod])));
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to load stores.');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  async function handleAddStore() { setSaving(true); setError(null); setMessage(null); try { await createStore(newStore); setNewStore({ name: "", code: "", city: "", pricingMethod: "markup", pricingPct: 30 }); const ss = await getStores(); setStores(ss); setMargins(Object.fromEntries(ss.map((s) => [s.id, s.marginPct]))); setMethods(Object.fromEntries(ss.map((s) => [s.id, s.pricingMethod]))); } catch (err) { setError(err instanceof Error ? err.message : "Could not add store."); } finally { setSaving(false); } }

  async function handleSave() {
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const updated = await Promise.all(
        stores.map((s) => updateStore(s.id, { marginPct: margins[s.id] ?? s.marginPct, pricingMethod: methods[s.id] ?? s.pricingMethod })),
      );
      setStores(updated);
      setMessage('Rollout saved — per-store pricing updated.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed.');
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <p>Loading stores…</p>;

  return (
    <div>
      <div className="card">
        <h2>Stores / Multi-store rollout</h2>
        <p className="muted">
          Set a pricing method and percent per store (markup by default). The price preview updates automatically:
          markup: price = cost × (1 + markup); gross margin: price = cost / (1 - margin). Preview below uses a $1.00 demo cost.
        </p>
        {error && <p className="error">{error}</p>}
        {message && <p>{message}</p>}
      </div>

      <div className="grid two">
        {stores.map((s) => {
          const margin = margins[s.id] ?? s.marginPct;
          const method = methods[s.id] ?? s.pricingMethod; const preview = method === "gross_margin" ? (margin >= 100 ? NaN : DEMO_COST / (1 - margin / 100)) : DEMO_COST * (1 + margin / 100);
          return (
            <div key={s.id} className="card">
              <h3>{s.name}</h3>
              <p className="muted">
                {s.address ?? ''} {s.commanderModel ? `· Commander ${s.commanderModel}` : ''}
              </p>
              <p>
                Status: <span className="badge">{s.status}</span>
              </p>
              <div className="field">
                <label htmlFor={`margin-${s.id}`}>{method === "gross_margin" ? "Gross margin %" : "Markup %"}</label><select aria-label="Pricing method" value={method} onChange={(e) => setMethods((m) => ({ ...m, [s.id]: e.target.value as Store["pricingMethod"] }))}><option value="markup">Markup %</option><option value="gross_margin">Gross margin %</option></select>
                <input
                  id={`margin-${s.id}`}
                  type="number"
                  min={0}
                  max={200}
                  step={0.5}
                  value={margin}
                  onChange={(e) =>
                    setMargins((m) => ({ ...m, [s.id]: Number(e.target.value) }))
                  }
                />
              </div>
              <p>
                Auto price preview (cost ${DEMO_COST.toFixed(2)}):{' '}
                <strong>${preview.toFixed(2)}</strong>
              </p>
            </div>
          );
        })}
      </div>

      {stores.length === 0 && (
        <p className="muted">No stores configured yet.</p>
      )}

      <div className="card"><h3>Add store</h3><div className="form-grid"><label>Name<input value={newStore.name} onChange={(e) => setNewStore({ ...newStore, name: e.target.value })} /></label><label>Code<input value={newStore.code} onChange={(e) => setNewStore({ ...newStore, code: e.target.value })} /></label><label>City<input value={newStore.city} onChange={(e) => setNewStore({ ...newStore, city: e.target.value })} /></label><label>Pricing method<select value={newStore.pricingMethod} onChange={(e) => setNewStore({ ...newStore, pricingMethod: e.target.value as Store["pricingMethod"] })}><option value="markup">Markup %</option><option value="gross_margin">Gross margin %</option></select></label><label>{newStore.pricingMethod === "gross_margin" ? "Gross margin %" : "Markup %"}<input type="number" min={0} max={500} value={newStore.pricingPct} onChange={(e) => setNewStore({ ...newStore, pricingPct: Number(e.target.value) })} /></label></div><button className="secondary" disabled={saving || !newStore.name || !newStore.code} onClick={() => void handleAddStore()}>Add store</button></div><button className="primary" onClick={() => void handleSave()} disabled={saving || stores.length === 0}>
        {saving ? 'Saving…' : 'Save rollout'}
      </button>
    </div>
  );
}
