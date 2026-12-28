import { useEffect, useState } from 'react';
import { getProducts, pushPriceBook, type Product } from '../api';

export default function PriceBook() {
  const [products, setProducts] = useState<Product[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const list = await getProducts();
      setProducts(list);
      setPrices(Object.fromEntries(list.map((p) => [p.id, p.price.toFixed(2)])));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the price book.');
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function push() {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      const changed = products
        .map((p) => ({
          productId: p.id,
          priceCents: Math.round(Number(prices[p.id] ?? p.price) * 100),
        }))
        .filter((c) => {
          const orig = products.find((p) => p.id === c.productId);
          return orig && Math.round(orig.price * 100) !== c.priceCents;
        });
      if (changed.length === 0) {
        setMessage('No prices changed — nothing to push.');
        return;
      }
      const res = await pushPriceBook(changed);
      setMessage(
        `Pushed ${res.pushedCount} price(s) to the register (simulated Commander). The register now rings these prices.`,
      );
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Push failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="notice">
        Price Book — the shelf prices the register rings. Edit a price, then push it to the
        register. The Commander feed is simulated until Horizon certification, so a push is
        recorded and acknowledged by the simulated register.
      </div>
      {error && <p className="error">{error}</p>}
      {message && <p>{message}</p>}
      <div className="card">
        <h2>Shelf prices</h2>
        {!loaded ? (
          <p className="muted">Loading…</p>
        ) : products.length === 0 ? (
          <p className="muted">No products stocked yet.</p>
        ) : (
          <div className="table-scroll" tabIndex={0}><p className="table-scroll-hint">Scroll sideways to see all columns</p><table>
            <thead>
              <tr>
                <th>Product</th>
                <th>Barcode</th>
                <th>Cost</th>
                <th>Price</th>
                <th>On hand</th>
              </tr>
            </thead>
            <tbody>
              {products.map((p) => (
                <tr key={p.id}>
                  <td>{p.name}</td>
                  <td>{p.barcode}</td>
                  <td>${p.cost.toFixed(2)}</td>
                  <td>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={prices[p.id] ?? p.price.toFixed(2)}
                      style={{ width: 90 }}
                      onChange={(e) => setPrices((prev) => ({ ...prev, [p.id]: e.target.value }))}
                    />
                  </td>
                  <td>{p.onHand}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <button className="primary" onClick={() => void push()} disabled={busy}>
            Push changed prices to register
          </button>
          <button className="secondary" onClick={() => void load()} disabled={busy}>
            Reload
          </button>
        </div>
      </div>
    </div>
  );
}
