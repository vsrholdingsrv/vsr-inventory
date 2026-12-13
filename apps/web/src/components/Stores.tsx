import { useEffect, useState, FormEvent } from 'react';
import { request, getStores, Store, updateStore } from '../api';
export default function Stores({ onChange }: { onChange?: () => void }) {
  const [rows, setRows] = useState<Store[]>([]),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const blank = {
    id: '',
    code: '',
    name: '',
    city: '',
    state: '',
    address: '',
    marginPct: 30,
  };
  const [d, setD] = useState(blank);
  async function load() {
    setRows(await getStores());
  }
  useEffect(() => {
    void load().catch((e) => setError(e.message));
  }, []);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await request(`/api/stores${d.id ? '/' + d.id : ''}`, {
        method: d.id ? 'PATCH' : 'POST',
        body: JSON.stringify(d),
      });
      if (d.id && rows.find((s) => s.id === d.id)?.marginPct !== d.marginPct)
        await updateStore(d.id, { marginPct: d.marginPct });
      setD(blank);
      await load();
      onChange?.();
      setMessage('Store saved. Choose it in the header to manage its stock.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h2>Stores</h2>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <div className="grid two">
        {rows.map((s) => (
          <div className="card" key={s.id}>
            <h3>{s.name}</h3>
            <p>
              {s.address} {s.city}
            </p>
            <p className="muted">Live Verifone connection pending.</p>
            <button
              onClick={() =>
                setD({
                  ...blank,
                  id: s.id,
                  name: s.name,
                  city: s.city ?? '',
                  address: s.address ?? '',
                  state: s.state ?? '',
                  code: s.code ?? '',
                  marginPct: s.marginPct,
                })
              }
            >
              Edit details
            </button>
          </div>
        ))}
      </div>
      <form className="card" onSubmit={save}>
        <h3>{d.id ? 'Edit store' : 'Create store'}</h3>
        {(['code', 'name', 'city', 'state', 'address'] as const)
          .filter((k) => !d.id || k !== 'code')
          .map((k) => (
            <label key={k}>
              {k[0].toUpperCase() + k.slice(1)}
              <input
                required={k === 'name' || k === 'code'}
                value={d[k]}
                onChange={(e) => setD({ ...d, [k]: e.target.value })}
              />
            </label>
          ))}
        {d.id && (
          <label>
            Price markup over cost (%)
            <input
              type="number"
              min={0}
              max={500}
              step="0.01"
              value={d.marginPct}
              onChange={(e) =>
                setD({ ...d, marginPct: Number(e.target.value) })
              }
            />
            <span className="muted">
              Changing this markup reprices stocked products at this store.
            </span>
          </label>
        )}
        <button className="primary" disabled={busy}>
          Save store
        </button>
        <button type="button" onClick={() => setD(blank)}>
          New store
        </button>
      </form>
    </>
  );
}
