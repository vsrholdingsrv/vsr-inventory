import { useEffect, useState, FormEvent } from 'react';
import { request } from '../api';
interface Vendor {
  id: string;
  name: string;
  contact: string | null;
  email: string | null;
  phone: string | null;
  active: boolean;
}
export default function Vendors() {
  const blank = {
    id: '',
    name: '',
    contact: '',
    email: '',
    phone: '',
    active: true,
  };
  const [rows, setRows] = useState<Vendor[]>([]),
    [draft, setDraft] = useState(blank),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function load() {
    setRows(await request<Vendor[]>('/api/ordering/suppliers'));
  }
  useEffect(() => {
    void load().catch((e) => setError(e.message));
  }, []);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await request(
        `/api/ordering/suppliers${draft.id ? '/' + draft.id : ''}`,
        {
          method: draft.id ? 'PATCH' : 'POST',
          body: JSON.stringify({
            ...draft,
            email: draft.email || null,
            phone: draft.phone || null,
            contact: draft.contact || null,
          }),
        },
      );
      setDraft(blank);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h2>Vendors</h2>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="card">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Contact</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{r.name}</td>
                <td>{r.contact}</td>
                <td>{r.email}</td>
                <td>{r.phone}</td>
                <td>{r.active ? 'Active' : 'Archived'}</td>
                <td>
                  <button
                    onClick={() =>
                      setDraft({
                        ...r,
                        contact: r.contact ?? '',
                        email: r.email ?? '',
                        phone: r.phone ?? '',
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
        {!rows.length && <p>No vendors yet. Add your first vendor below.</p>}
      </div>
      <form className="card" onSubmit={save}>
        <h3>{draft.id ? 'Edit vendor' : 'Add vendor'}</h3>
        {(['name', 'contact', 'email', 'phone'] as const).map((k) => (
          <label key={k}>
            {k[0].toUpperCase() + k.slice(1)}
            <input
              type={k === 'email' ? 'email' : 'text'}
              required={k === 'name'}
              value={draft[k]}
              onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}
            />
          </label>
        ))}
        {draft.id && (
          <label>
            <input
              type="checkbox"
              checked={draft.active}
              onChange={(e) => setDraft({ ...draft, active: e.target.checked })}
            />
            Active (archive to stop new orders; history is retained)
          </label>
        )}
        <div className="actions">
          <button disabled={busy} className="primary">
            Save vendor
          </button>
          <button type="button" onClick={() => setDraft(blank)}>
            New vendor
          </button>
        </div>
      </form>
    </>
  );
}
