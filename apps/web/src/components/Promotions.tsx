import { useEffect, useState } from 'react';
import {
  getCatalog,
  getPromotions,
  createPromotion,
  togglePromotion,
  type Promotion,
  type Product,
} from '../api';

function describe(p: Promotion): string {
  if (p.type === 'multibuy') return `Buy ${p.buy_qty} for $${((p.pay_cents ?? 0) / 100).toFixed(2)}`;
  if (p.type === 'bogo') return `Buy ${p.buy_qty}, get ${p.free_qty} free`;
  return `${p.pct_off}% off`;
}

export default function Promotions() {
  const [promos, setPromos] = useState<Promotion[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [catalog, setCatalog] = useState<Product[]>([]);
  const [productId, setProductId] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<'multibuy' | 'bogo' | 'percent_off'>('multibuy');
  const [buyQty, setBuyQty] = useState('2');
  const [pay, setPay] = useState('5.00');
  const [freeQty, setFreeQty] = useState('1');
  const [pctOff, setPctOff] = useState('20');
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const [list, cat] = await Promise.all([getPromotions(), getCatalog()]);
      setPromos(list);
      setCatalog(cat);
      if (cat.length > 0 && !productId) setProductId(cat[0].id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load promotions.');
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function create() {
    setError(null);
    setMessage(null);
    if (!productId || !name.trim()) {
      setError('Pick a product and name the deal.');
      return;
    }
    setBusy(true);
    try {
      await createPromotion({
        productId,
        name: name.trim(),
        type,
        buyQty: Number(buyQty) || 1,
        freeQty: type === 'bogo' ? Number(freeQty) || 0 : 0,
        payCents: type === 'multibuy' ? Math.round(Number(pay) * 100) : undefined,
        pctOff: type === 'percent_off' ? Number(pctOff) : undefined,
      });
      setName('');
      setMessage('Deal created — it applies at the register from now on.');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not create the deal.');
    } finally {
      setBusy(false);
    }
  }

  async function toggle(p: Promotion) {
    try {
      await togglePromotion(p.id, !p.active);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update the deal.');
    }
  }

  const productName = (id: string) => catalog.find((p) => p.id === id)?.name ?? id;

  return (
    <div>
      <div className="notice">
        Promotions — deals the register applies automatically: 2 for $5, buy 2 get 1 free, or a
        percent off. One deal per product; when two could apply, the bigger saving wins.
      </div>
      {error && <p className="error">{error}</p>}
      {message && <p>{message}</p>}
      <div className="card">
        <h2>New deal</h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <select value={productId} onChange={(e) => setProductId(e.target.value)}>
            {catalog.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · {p.barcode}
              </option>
            ))}
          </select>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Deal name, e.g. 2 for $5" />
          <select value={type} onChange={(e) => setType(e.target.value as typeof type)}>
            <option value="multibuy">Multibuy (buy N for $X)</option>
            <option value="bogo">Buy N get M free</option>
            <option value="percent_off">Percent off</option>
          </select>
          <label>
            Buy{' '}
            <input type="number" min={1} value={buyQty} style={{ width: 60 }} onChange={(e) => setBuyQty(e.target.value)} />
          </label>
          {type === 'multibuy' && (
            <label>
              for ${' '}
              <input type="number" min={0} step="0.01" value={pay} style={{ width: 80 }} onChange={(e) => setPay(e.target.value)} />
            </label>
          )}
          {type === 'bogo' && (
            <label>
              get{' '}
              <input type="number" min={1} value={freeQty} style={{ width: 60 }} onChange={(e) => setFreeQty(e.target.value)} />{' '}
              free
            </label>
          )}
          {type === 'percent_off' && (
            <label>
              <input type="number" min={1} max={100} value={pctOff} style={{ width: 60 }} onChange={(e) => setPctOff(e.target.value)} />{' '}
              % off
            </label>
          )}
          <button className="primary" onClick={() => void create()} disabled={busy}>
            Create deal
          </button>
        </div>
      </div>
      <div className="card">
        <h2>Deals</h2>
        {!loaded ? (
          <p className="muted">Loading…</p>
        ) : promos.length === 0 ? (
          <p className="muted">No deals yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Deal</th>
                <th>Product</th>
                <th>Offer</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {promos.map((p) => (
                <tr key={p.id}>
                  <td>{p.name}</td>
                  <td>{productName(p.product_id)}</td>
                  <td>{describe(p)}</td>
                  <td>{p.active ? 'Live' : 'Off'}</td>
                  <td>
                    <button className="secondary" onClick={() => void toggle(p)}>
                      {p.active ? 'Turn off' : 'Turn on'}
                    </button>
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
