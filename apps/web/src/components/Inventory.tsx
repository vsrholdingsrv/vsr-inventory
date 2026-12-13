import { useEffect, useState, FormEvent } from 'react';
import { request, getProducts, Product, activeStore } from '../api';
interface Vendor {
  id: string;
  name: string;
  active: boolean;
}
interface Catalog {
  id: string;
  name: string;
  barcode: string;
  cost_cents: number;
  price_cents: number;
  category: string | null;
}
export default function Inventory() {
  const blank = {
    id: '',
    name: '',
    barcode: '',
    category: '',
    cost: '0.00',
    price: '0.00',
    parQty: 0,
    reorderPoint: 0,
    location: '',
    supplierId: '',
  };
  const [d, setD] = useState(blank),
    [rows, setRows] = useState<Product[]>([]),
    [vendors, setVendors] = useState<Vendor[]>([]),
    [catalog, setCatalog] = useState<Catalog[]>([]),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  async function load() {
    const [r, v, c] = await Promise.all([
      getProducts(),
      request<Vendor[]>('/api/ordering/suppliers'),
      request<Catalog[]>('/api/catalog'),
    ]);
    setRows(r);
    setVendors(v);
    setCatalog(c);
  }
  useEffect(() => {
    void load().catch((e) => setError(e.message));
  }, []);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    try {
      if (
        !/^\d+(\.\d{1,2})?$/.test(d.cost) ||
        !/^\d+(\.\d{1,2})?$/.test(d.price)
      )
        throw new Error(
          'Enter costs and prices with at most two decimal places.',
        );
      const b = {
        ...d,
        storeId: activeStore(),
        costCents: Math.round(Number(d.cost) * 100),
        priceCents: Math.round(Number(d.price) * 100),
        supplierId: d.supplierId || null,
      };
      let id = d.id;
      if (!id) {
        const p = await request<{ id: string }>('/api/products', {
          method: 'POST',
          body: JSON.stringify(b),
        });
        id = p.id;
        setD({ ...d, id });
      }
      await request(`/api/products/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(b),
      });
      setD(blank);
      await load();
      setMessage(
        'Product and store setup saved. No stock was added; use Receive or Counting.',
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h2>Inventory setup</h2>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <div className="card">
        <p>
          Names, barcodes, and costs are shared across stores. Prices, par
          levels, reorder points, locations, and vendors belong to the selected
          store.
        </p>
        <table>
          <thead>
            <tr>
              <th>Product</th>
              <th>UPC</th>
              <th>On hand</th>
              <th>Reorder / par</th>
              <th>Vendor</th>
              <th>Location</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td>{p.barcode}</td>
                <td>{p.onHand}</td>
                <td>
                  {p.reorderPoint} / {p.par}
                </td>
                <td>{p.supplier}</td>
                <td>{p.location}</td>
                <td>
                  <button
                    onClick={() =>
                      setD({
                        id: p.id,
                        name: p.name,
                        barcode: p.barcode,
                        category:
                          catalog.find((c) => c.id === p.id)?.category ?? '',
                        cost: p.cost.toFixed(2),
                        price: p.price.toFixed(2),
                        parQty: p.par,
                        reorderPoint: p.reorderPoint,
                        location: p.location,
                        supplierId: p.supplierId ?? '',
                      })
                    }
                  >
                    Edit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <p>No products at this store yet.</p>}
      </div>
      <form onSubmit={save} className="card">
        <h3>{d.id ? 'Edit / stock existing product' : 'Create product'}</h3>
        <label>
          Add an existing catalog product to this store
          <select
            value=""
            onChange={(e) => {
              const c = catalog.find((c) => c.id === e.target.value);
              if (c)
                setD({
                  ...blank,
                  id: c.id,
                  name: c.name,
                  barcode: c.barcode,
                  category: c.category ?? '',
                  cost: (c.cost_cents / 100).toFixed(2),
                  price: (c.price_cents / 100).toFixed(2),
                });
            }}
          >
            <option value="">Choose product…</option>
            {catalog
              .filter((c) => !rows.some((r) => r.id === c.id))
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {c.barcode}
                </option>
              ))}
          </select>
        </label>
        <div className="grid two">
          {(
            [
              'name',
              'barcode',
              'category',
              'cost',
              'price',
              'location',
            ] as const
          ).map((k) => (
            <label key={k}>
              {k[0].toUpperCase() + k.slice(1)}
              <input
                required={['name', 'barcode', 'cost', 'price'].includes(k)}
                value={d[k]}
                onChange={(e) => setD({ ...d, [k]: e.target.value })}
              />
            </label>
          ))}
          {(['parQty', 'reorderPoint'] as const).map((k) => (
            <label key={k}>
              {k === 'parQty' ? 'Par quantity' : 'Reorder point'}
              <input
                type="number"
                min={0}
                step={1}
                required
                value={d[k]}
                onChange={(e) => setD({ ...d, [k]: Number(e.target.value) })}
              />
            </label>
          ))}
          <label>
            Vendor
            <select
              value={d.supplierId}
              onChange={(e) => setD({ ...d, supplierId: e.target.value })}
            >
              <option value="">No vendor</option>
              {vendors
                .filter((v) => v.active || v.id === d.supplierId)
                .map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
            </select>
          </label>
        </div>
        <div className="actions">
          <button className="primary" disabled={busy}>
            Save product
          </button>
          <button type="button" onClick={() => setD(blank)}>
            New product
          </button>
        </div>
      </form>
    </>
  );
}
