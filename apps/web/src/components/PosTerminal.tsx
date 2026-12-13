import { useEffect, useState } from 'react';
import {
  getProductByBarcode,
  simulateSale,
  quotePrices,
  type Product,
} from '../api';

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
  const [transactionId, setTransactionId] = useState(() => crypto.randomUUID());
  const [quote, setQuote] = useState<{
    totalCents: number;
    discountCents: number;
    names: string[];
  } | null>(null);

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
          names: [
            ...new Set(
              q.lines
                .map((x) => x.promotionName)
                .filter((n): n is string => n !== null),
            ),
          ],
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
      const p = await getProductByBarcode(code);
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
      setError(
        e instanceof Error ? e.message : `No product found for ${code}.`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function completeSale() {
    if (lines.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await simulateSale(
        lines.map((l) => ({ productId: l.product.id, qty: l.qty })),
        transactionId,
      );
      setMessage(
        result.duplicate
          ? 'This transaction was already posted; no duplicate sale was created.'
          : `Simulated sale complete — $${(result.totalCents / 100).toFixed(2)}`,
      );
      setTransactionId(crypto.randomUUID());
      setLines([]);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'Sale could not be confirmed. Retry uses the same transaction ID.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="notice">
        POS Terminal — simulated sales post together when you complete the
        transaction. The Commander feed is simulated; this terminal posts sales
        through the VSR API.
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
            placeholder="Scan or type a barcode, then Enter"
            inputMode="numeric"
            autoFocus
          />
          <button
            className="primary"
            onClick={() => void ring()}
            disabled={busy}
          >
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
                            x.product.barcode === l.product.barcode
                              ? { ...x, qty: capped }
                              : x,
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
                        setLines((prev) =>
                          prev.filter(
                            (x) => x.product.barcode !== l.product.barcode,
                          ),
                        )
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
        <p className="stat">
          Total: ${(quote ? quote.totalCents / 100 : total).toFixed(2)}
        </p>
        {quote && quote.discountCents > 0 && (
          <p>
            Deals applied ({quote.names.join(', ')}): you save $
            {(quote.discountCents / 100).toFixed(2)} off the ${total.toFixed(2)}{' '}
            list price.
          </p>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            className="primary"
            onClick={() => void completeSale()}
            disabled={busy || lines.length === 0}
          >
            Complete sale
          </button>
          <button
            className="secondary"
            onClick={() => setLines([])}
            disabled={lines.length === 0}
          >
            Void
          </button>
        </div>
      </div>
    </div>
  );
}
