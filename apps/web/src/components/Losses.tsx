import { useEffect, useState, FormEvent } from 'react';
import { request, getProducts, Product, activeStore } from '../api';
export default function Losses() {
  const [products, setProducts] = useState<Product[]>([]),
    [id, setId] = useState(''),
    [qty, setQty] = useState(1),
    [type, setType] = useState('shrinkage'),
    [note, setNote] = useState(''),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    void getProducts()
      .then((p) => {
        setProducts(p);
        setId(p[0]?.id ?? '');
      })
      .catch((e) => setError(e.message));
  }, []);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await request('/api/movements', {
        method: 'POST',
        body: JSON.stringify({
          storeId: activeStore(),
          productId: id,
          type,
          qty,
          note,
        }),
      });
      setMessage('Loss recorded in the inventory ledger.');
      setProducts(await getProducts());
      setNote('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="card" onSubmit={save}>
      <h2>Record inventory loss</h2>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <label>
        Product
        <select required value={id} onChange={(e) => setId(e.target.value)}>
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.onHand} on hand
            </option>
          ))}
        </select>
      </label>
      <label>
        Reason
        <select value={type} onChange={(e) => setType(e.target.value)}>
          {['shrinkage', 'damage', 'waste', 'expired'].map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
      </label>
      <label>
        Quantity
        <input
          type="number"
          min={1}
          step={1}
          required
          value={qty}
          onChange={(e) => setQty(Number(e.target.value))}
        />
      </label>
      <label>
        Explanation
        <input
          required
          minLength={3}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      <button className="primary" disabled={busy || !id}>
        Record loss
      </button>
    </form>
  );
}
