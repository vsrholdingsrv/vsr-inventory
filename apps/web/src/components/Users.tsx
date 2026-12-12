import { useEffect, useState } from 'react';
import {
  createUser,
  getStores,
  listUsers,
  updateUser,
  type ManagedUser,
  type Role,
  type Store,
} from '../api';

/**
 * Owner-only user admin: who can sign in, with what role, at which
 * store. Employees see only their own store and cannot open Billing,
 * Stores, Price Book, Commander Pull or this tab.
 */
export default function Users() {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [stores, setStores] = useState<Store[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<Role>('employee');
  const [storeId, setStoreId] = useState('');

  async function refresh() {
    const [u, s] = await Promise.all([listUsers(), getStores()]);
    setUsers(u);
    setStores(s);
    if (!storeId && s.length > 0) setStoreId(s[0].id);
  }

  useEffect(() => {
    refresh().catch((err) =>
      setError(err instanceof Error ? err.message : 'Could not load users'),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function addUser(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await createUser({
        name,
        email,
        password,
        role,
        storeId: role === 'employee' ? storeId : undefined,
      });
      setNotice(
        `${name} can now sign in as ${role === 'owner' ? 'an owner' : 'an employee'}. Share the password with them directly.`,
      );
      setName('');
      setEmail('');
      setPassword('');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add user');
    } finally {
      setBusy(false);
    }
  }

  async function toggleActive(user: ManagedUser) {
    setError('');
    setNotice('');
    try {
      await updateUser(user.id, { active: !user.active });
      setNotice(
        user.active
          ? `${user.name} is turned off and signed out everywhere.`
          : `${user.name} can sign in again.`,
      );
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update user');
    }
  }

  return (
    <div>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>People who can sign in</h2>
        <p className="muted">
          Owners see every store and manage users, billing and prices.
          Employees work in one store only.
        </p>
        {error && <p className="error">{error}</p>}
        {notice && <p className="notice">{notice}</p>}
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th>Store</th>
              <th>Status</th>
              <th>Last sign-in</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td>{u.name}</td>
                <td>{u.email}</td>
                <td>
                  <span className="badge">{u.role}</span>
                </td>
                <td>{u.role === 'owner' ? 'All stores' : (u.storeName ?? '—')}</td>
                <td>{u.active ? 'Active' : 'Turned off'}</td>
                <td>
                  {u.lastLoginAt
                    ? new Date(u.lastLoginAt).toLocaleString()
                    : 'Never'}
                </td>
                <td>
                  <button className="secondary" onClick={() => toggleActive(u)}>
                    {u.active ? 'Turn off' : 'Turn on'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Add a person</h2>
        <form onSubmit={addUser}>
          <div className="grid two">
            <div className="field">
              <label htmlFor="user-name">Name</label>
              <input
                id="user-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="user-email">Email</label>
              <input
                id="user-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="user-password">Password (at least 8 characters)</label>
              <input
                id="user-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={8}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="user-role">Role</label>
              <select
                id="user-role"
                value={role}
                onChange={(e) => setRole(e.target.value as Role)}
              >
                <option value="employee">Employee — one store</option>
                <option value="owner">Owner — every store</option>
              </select>
            </div>
            {role === 'employee' && (
              <div className="field">
                <label htmlFor="user-store">Store</label>
                <select
                  id="user-store"
                  value={storeId}
                  onChange={(e) => setStoreId(e.target.value)}
                  required
                >
                  {stores.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                      {s.city ? ` — ${s.city}` : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          <button className="primary" type="submit" disabled={busy}>
            {busy ? 'Adding…' : 'Add person'}
          </button>
        </form>
      </div>
    </div>
  );
}
