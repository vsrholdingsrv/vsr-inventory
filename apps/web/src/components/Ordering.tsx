import PurchaseOrderReview from './PurchaseOrderReview';
import { useEffect, useState } from 'react';
import {
  getCatalog,
  getSuppliers,
  createSupplier,
  getPurchaseOrders,
  createPurchaseOrder,
  receivePurchaseOrder,
  getOrderSuggestions,
  type Supplier,
  type PurchaseOrder,
  type Product,
} from '../api';

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

interface DraftLine {
  productId: string;
  qty: string;
  unitCost: string;
}

export default function Ordering({ owner = true }: { owner?: boolean }) {
  const [selected, setSelected] = useState('');
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [pos, setPos] = useState<PurchaseOrder[]>([]);
  const [catalog, setCatalog] = useState<Product[]>([]);
  const [suggestions, setSuggestions] = useState<
    {
      product_id: string;
      name: string;
      on_hand: number;
      par_qty: number;
      suggested_qty: number;
      cost_cents: number;
    }[]
  >([]);
  const [supplierName, setSupplierName] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [lines, setLines] = useState<DraftLine[]>([
    { productId: '', qty: '12', unitCost: '' },
  ]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const [s, p, c, sug] = await Promise.all([
        getSuppliers(),
        getPurchaseOrders(),
        getCatalog(),
        getOrderSuggestions(),
      ]);
      const active = s.filter(
        (v) => (v as Supplier & { active?: boolean }).active !== false,
      );
      setSuppliers(active);
      setPos(p);
      setCatalog(c);
      setSuggestions(sug);
      if (!active.some((v) => v.id === supplierId))
        setSupplierId(active[0]?.id ?? '');
      if (c.length > 0) {
        setLines((prev) =>
          prev.map((l) =>
            l.productId
              ? l
              : { ...l, productId: c[0].id, unitCost: c[0].cost.toFixed(2) },
          ),
        );
      }
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Could not load ordering data.',
      );
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function addSupplier() {
    setError(null);
    setMessage(null);
    if (!supplierName.trim()) {
      setError('Enter a supplier name.');
      return;
    }
    setBusy(true);
    try {
      await createSupplier({ name: supplierName.trim() });
      setSupplierName('');
      setMessage('Supplier added.');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not add the supplier.');
    } finally {
      setBusy(false);
    }
  }

  async function createPO() {
    setError(null);
    setMessage(null);
    const valid = lines.filter((l) => l.productId && Number(l.qty) > 0);
    if (!supplierId || valid.length === 0) {
      setError('Pick a supplier and at least one product with a quantity.');
      return;
    }
    setBusy(true);
    try {
      await createPurchaseOrder({
        supplierId,
        lines: valid.map((l) => ({
          productId: l.productId,
          qty: Number(l.qty),
          unitCostCents: Math.round(Number(l.unitCost || 0) * 100),
        })),
      });
      setMessage('Purchase order drafted — send it when ready.');
      setLines([
        {
          productId: catalog[0]?.id ?? '',
          qty: '12',
          unitCost: catalog[0]?.cost.toFixed(2) ?? '',
        },
      ]);
      await load();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Could not create the purchase order.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function receive(po: PurchaseOrder) {
    setError(null);
    setMessage(null);
    try {
      const res = await receivePurchaseOrder(po.id);
      setMessage(
        `Received — ${res.receivedLines} line(s) posted to the ledger as stock in.`,
      );
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not receive the order.');
    }
  }

  function addSuggestion(s: {
    product_id: string;
    cost_cents: number;
    suggested_qty: number;
  }) {
    setLines((prev) => [
      ...prev.filter((l) => l.productId),
      {
        productId: s.product_id,
        qty: String(Math.max(1, s.suggested_qty)),
        unitCost: (s.cost_cents / 100).toFixed(2),
      },
    ]);
  }

  return (
    <div>
      <div className="notice">
        Ordering — suppliers and purchase orders. Draft an order, review and
        email it (or export it for external delivery), and when the delivery
        arrives, receiving it posts every line to the ledger as stock in. A sent
        order can only be received once.
      </div>
      {owner && selected && (
        <PurchaseOrderReview
          key={selected}
          id={selected}
          onDone={() => {
            setSelected('');
            void load();
          }}
        />
      )}
      {error && <p className="error">{error}</p>}
      {message && <p>{message}</p>}
      {suggestions.length > 0 && (
        <div className="card">
          <h2>Low stock — order suggestions</h2>
          <table>
            <thead>
              <tr>
                <th>Product</th>
                <th>On hand</th>
                <th>Par</th>
                <th>Suggested</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {suggestions.map((s) => (
                <tr key={s.product_id}>
                  <td>{s.name}</td>
                  <td>{s.on_hand}</td>
                  <td>{s.par_qty}</td>
                  <td>{s.suggested_qty}</td>
                  <td>
                    <button
                      className="secondary"
                      onClick={() => addSuggestion(s)}
                    >
                      Add to order
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="card">
        <h2>New purchase order</h2>
        <div
          style={{
            display: 'flex',
            gap: 8,
            flexWrap: 'wrap',
            marginBottom: 12,
          }}
        >
          <select
            value={supplierId}
            onChange={(e) => setSupplierId(e.target.value)}
          >
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <input
            value={supplierName}
            onChange={(e) => setSupplierName(e.target.value)}
            placeholder="New supplier name"
          />
          <button
            className="secondary"
            onClick={() => void addSupplier()}
            disabled={busy}
          >
            Add supplier
          </button>
        </div>
        {lines.map((l, i) => (
          <div
            key={i}
            style={{
              display: 'flex',
              gap: 8,
              flexWrap: 'wrap',
              marginBottom: 8,
            }}
          >
            <select
              value={l.productId}
              onChange={(e) =>
                setLines((prev) =>
                  prev.map((x, j) => {
                    if (j !== i) return x;
                    const p = catalog.find((c) => c.id === e.target.value);
                    return {
                      ...x,
                      productId: e.target.value,
                      unitCost: p ? p.cost.toFixed(2) : x.unitCost,
                    };
                  }),
                )
              }
            >
              {catalog.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <label>
              Qty{' '}
              <input
                type="number"
                min={1}
                value={l.qty}
                style={{ width: 70 }}
                onChange={(e) =>
                  setLines((prev) =>
                    prev.map((x, j) =>
                      j === i ? { ...x, qty: e.target.value } : x,
                    ),
                  )
                }
              />
            </label>
            <label>
              Unit cost ${' '}
              <input
                type="number"
                min={0}
                step="0.01"
                value={l.unitCost}
                style={{ width: 80 }}
                onChange={(e) =>
                  setLines((prev) =>
                    prev.map((x, j) =>
                      j === i ? { ...x, unitCost: e.target.value } : x,
                    ),
                  )
                }
              />
            </label>
          </div>
        ))}
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            className="secondary"
            onClick={() =>
              setLines((prev) => [
                ...prev,
                {
                  productId: catalog[0]?.id ?? '',
                  qty: '12',
                  unitCost: catalog[0]?.cost.toFixed(2) ?? '',
                },
              ])
            }
          >
            Add line
          </button>
          <button
            className="primary"
            onClick={() => void createPO()}
            disabled={busy}
          >
            Create purchase order
          </button>
        </div>
      </div>
      <div className="card">
        <h2>Purchase orders</h2>
        {!loaded ? (
          <p className="muted">Loading…</p>
        ) : pos.length === 0 ? (
          <p className="muted">No purchase orders yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>Supplier</th>
                <th>Lines</th>
                <th>Total cost</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {pos.map((po) => (
                <tr key={po.id}>
                  <td>{po.id.slice(0, 8)}</td>
                  <td>{po.supplier_name}</td>
                  <td>{po.line_count}</td>
                  <td>{dollars(po.total_cost_cents)}</td>
                  <td>
                    {po.status}
                    {po.delivery_status && po.delivery_status !== 'not_sent'
                      ? ` · ${po.delivery_status}`
                      : ''}
                  </td>
                  <td>
                    {po.status === 'draft' && !owner && (
                      <span className="muted">Owner reviews delivery</span>
                    )}
                    {po.status === 'draft' && owner && (
                      <button
                        className="secondary"
                        onClick={() => setSelected(po.id)}
                      >
                        Review / send
                      </button>
                    )}
                    {po.status === 'sent' && (
                      <button
                        className="primary"
                        onClick={() => void receive(po)}
                      >
                        Receive
                      </button>
                    )}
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
