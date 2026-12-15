import { useEffect, useState } from 'react';
import { getProducts, postSale, quotePrices, type Product } from '../api';

interface Line {
  product: Product;
  qty: number;
}

export default function PosTerminal() {
  const [barcode, setBarcode] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [quote, setQuote] = useState<{ totalCents: number; discountCents: number; names: string[] } | null>(null);
  const [catalog, setCatalog] = useState<Product[]>([]);

  // Load the store's products once so cashiers can ring by name,
  // not only by barcode.
  useEffect(() => {
    getProducts().then(setCatalog).catch(() => undefined);
  }, []);

  const total = lines.reduce((s, l) => s + l.qty * l.product.price, 0);

  // Price the current transaction with the store's live deals, so the
  // customer is charged the deal price, not the list price.
  useEffect(() => {
    if (lines.length === 0) {
      setQuote(null);
      return;
    }
    let cancelled = false;
    void quotePrices(
      lines.map((l) => ({
        productId: l.product.id,
        qty: l.qty,
        unitPriceCents: Math.round(l.product.price * 100),
      })),
    )
      .then((q) => {
        if (cancelled) return;
        setQuote({
          totalCents: q.totalCents,
          discountCents: q.discountCents,
          names: [...new Set(q.lines.map((x) => x.promotionName).filter((n): n is string => n !== null))],
        });
      })
      .catch(() => {
        if (!cancelled) setQuote(null);
      });
    return () => {
      cancelled = true;
    };
  }, [lines]);

  async function ring() {
    const code = barcode.trim();
    if (!code) return;
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      let products = catalog;
      if (products.length === 0) {
        products = await getProducts();
        setCatalog(products);
      }
      const lower = code.toLowerCase();
      const p =
        products.find((x) => x.barcode === code) ??
        products.find((x) => x.name.toLowerCase() === lower) ??
        (() => {
          const partial = products.filter((x) =>
            x.name.toLowerCase().includes(lower),
          );
          return partial.length === 1 ? partial[0] : undefined;
        })();
      if (!p) {
        const partial = products
          .filter((x) => x.name.toLowerCase().includes(lower))
          .slice(0, 5)
          .map((x) => x.name);
        throw new Error(
          partial.length > 1
            ? `More than one match — pick one: ${partial.join(', ')}`
            : `No product matching "${code}". Type part of the name or scan the barcode.`,
        );
      }
      const existing = lines.find((l) => l.product.barcode === p.barcode);
      if ((existing?.qty ?? 0) + 1 > p.onHand) {
        setError(`Only ${p.onHand} on hand for ${p.name} — cannot ring more.`);
        return;
      }
      setLines((prev) => {
        if (existing) {
          return prev.map((l) =>
            l.product.barcode === p.barcode ? { ...l, qty: l.qty + 1 } : l,
          );
        }
        return [...prev, { product: p, qty: 1 }];
      });
      setBarcode('');
    } catch (e) {
      setError(e instanceof Error ? e.message : `No product found for ${code}.`);
    } finally {
      setBusy(false);
    }
  }

  async function completeSale() {
    if (lines.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      let grandTotal = 0;
      const note =
        quote && quote.discountCents > 0
          ? `Sale — POS Terminal — deals (${quote.names.join(', ')}) saved $${(quote.discountCents / 100).toFixed(2)}`
          : undefined;
      for (const line of lines) {
        const res = await postSale({ barcode: line.product.barcode, qty: line.qty, note });
        grandTotal += res.transactionTotal;
      }
      const charged = quote ? quote.totalCents / 100 : grandTotal;
      setMessage(
        `Sale complete — ${lines.length} line(s), total $${charged.toFixed(2)}` +
          (quote && quote.discountCents > 0
            ? ` (deals saved $${(quote.discountCents / 100).toFixed(2)}).`
            : '.'),
      );
      setLines([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Sale failed. Some lines may already be posted — check the Ledger.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="notice">
        POS Terminal — sales post to the ledger as they are rung. In the prototype the
        Commander feed is simulated; this terminal posts sales through the VSR API.
      </div>

      <div className="card">
        <h2>Ring a sale</h2>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            value={barcode}
            onChange={(e) => setBarcode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void ring();
            }}
            placeholder="Scan barcode or type product name, then Enter"
            list="pos-products"
            autoFocus
          />
          <datalist id="pos-products">
            {catalog.map((p) => (
              <option key={p.barcode} value={p.name}>
                {p.barcode} · ${p.price.toFixed(2)} · {p.onHand} on hand
              </option>
            ))}
          </datalist>
          <button className="primary" onClick={() => void ring()} disabled={busy}>
            Add
          </button>
        </div>
        {error && <p className="error">{error}</p>}
        {message && <p>{message}</p>}
      </div>

      <div className="card">
        <h2>Current transaction</h2>
        {lines.length === 0 ? (
          <p className="muted">No items yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Product</th>
                <th>Qty</th>
                <th>Price</th>
                <th>Line total</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.product.barcode}>
                  <td>{l.product.name}</td>
                  <td>
                    <input
                      type="number"
                      min={1}
                      max={l.product.onHand}
                      value={l.qty}
                      style={{ width: 80 }}
                      onChange={(e) => {
                        const n = Number(e.target.value);
                        const capped = Number.isFinite(n)
                          ? Math.max(1, Math.min(n, l.product.onHand))
                          : 1;
                        setLines((prev) =>
                          prev.map((x) =>
                            x.product.barcode === l.product.barcode ? { ...x, qty: capped } : x,
                          ),
                        );
                      }}
                    />
                  </td>
                  <td>${l.product.price.toFixed(2)}</td>
                  <td>${(l.qty * l.product.price).toFixed(2)}</td>
                  <td>
                    <button
                      className="secondary"
                      onClick={() =>
                        setLines((prev) => prev.filter((x) => x.product.barcode !== l.product.barcode))
                      }
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="stat">Total: ${(quote ? quote.totalCents / 100 : total).toFixed(2)}</p>
        {quote && quote.discountCents > 0 && (
          <p>
            Deals applied ({quote.names.join(', ')}): you save ${(quote.discountCents / 100).toFixed(2)} off the
            ${total.toFixed(2)} list price.
          </p>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="primary" onClick={() => void completeSale()} disabled={busy || lines.length === 0}>
            Complete sale
          </button>
          <button className="secondary" onClick={() => setLines([])} disabled={lines.length === 0}>
            Void
          </button>
        </div>
      </div>
    </div>
  );
}
