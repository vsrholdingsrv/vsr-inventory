import { useEffect, useState, FormEvent } from 'react';
import { request, getStores, Store } from '../api';
import { User } from './Login';
export default function Accounts({ user }: { user: User }) {
  const [users, setUsers] = useState<User[]>([]),
    [stores, setStores] = useState<Store[]>([]),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const blank = {
    id: '',
    email: '',
    name: '',
    role: 'employee' as 'owner' | 'manager' | 'employee',
    storeIds: [] as string[],
    active: true,
    password: '',
  };
  const [draft, setDraft] = useState(blank),
    [current, setCurrent] = useState(''),
    [password, setPassword] = useState('');
  async function load() {
    if (user.role === 'owner') {
      setUsers(await request<User[]>('/api/auth/users'));
      setStores(await getStores());
    }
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
      await request(`/api/auth/users${draft.id ? '/' + draft.id : ''}`, {
        method: draft.id ? 'PATCH' : 'POST',
        body: JSON.stringify({
          ...draft,
          password: draft.password || undefined,
        }),
      });
      setDraft(blank);
      await load();
      setMessage(
        'Account saved. Existing sessions for edited accounts were revoked.',
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function change(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await request('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: current, password }),
      });
      setCurrent('');
      setPassword('');
      setMessage('Password changed. Other sessions were signed out.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h2>Accounts</h2>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <form className="card" onSubmit={change}>
        <h3>Change your password</h3>
        <label>
          Current password
          <input
            required
            autoComplete="current-password"
            type="password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </label>
        <label>
          New password (12+ characters)
          <input
            required
            minLength={12}
            maxLength={200}
            autoComplete="new-password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <button disabled={busy} className="primary">
          Change password
        </button>
      </form>
      {user.role === 'owner' && (
        <>
          <div className="card">
            <h3>Team</h3>
            <p>
              Owners manage all stores. Employees receive stock, count
              inventory, record losses, and review invoices at assigned stores.
            </p>
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>{u.name}</td>
                    <td>{u.email}</td>
                    <td>{u.role}</td>
                    <td>{u.active ? 'Active' : 'Disabled'}</td>
                    <td>
                      <button
                        disabled={u.id === user.id || busy}
                        onClick={() =>
                          setDraft({ ...blank, ...u, active: u.active ?? true })
                        }
                      >
                        Edit
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <form className="card" onSubmit={save}>
            <h3>{draft.id ? 'Edit account' : 'Create account'}</h3>
            <label>
              Name
              <input
                required
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label>
              Email
              <input
                required
                type="email"
                value={draft.email}
                onChange={(e) => setDraft({ ...draft, email: e.target.value })}
              />
            </label>
            <label>
              {draft.id
                ? 'New password (leave blank to keep)'
                : 'Initial password (12+ characters)'}
              <input
                type="password"
                autoComplete="new-password"
                required={!draft.id}
                minLength={12}
                maxLength={200}
                value={draft.password}
                onChange={(e) =>
                  setDraft({ ...draft, password: e.target.value })
                }
              />
            </label>
            <label>
              Role
              <select
                value={draft.role}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    role: e.target.value as 'owner' | 'manager' | 'employee',
                  })
                }
              >
                <option value="employee">Employee</option>
                <option value="manager">Manager</option>
                <option value="owner">Owner</option>
              </select>
            </label>
            {draft.role !== 'owner' && (
              <fieldset>
                <legend>Assigned stores</legend>
                {stores.map((s) => (
                  <label key={s.id}>
                    <input
                      type="checkbox"
                      checked={draft.storeIds.includes(s.id)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          storeIds: e.target.checked
                            ? [...draft.storeIds, s.id]
                            : draft.storeIds.filter((id) => id !== s.id),
                        })
                      }
                    />
                    {s.name}
                  </label>
                ))}
              </fieldset>
            )}
            <label>
              <input
                type="checkbox"
                checked={draft.active}
                onChange={(e) =>
                  setDraft({ ...draft, active: e.target.checked })
                }
              />
              Account active
            </label>
            <div className="actions">
              <button disabled={busy} className="primary">
                Save account
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setDraft(blank)}
              >
                New account
              </button>
            </div>
          </form>
        </>
      )}
    </>
  );
}
