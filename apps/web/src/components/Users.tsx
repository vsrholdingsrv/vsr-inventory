import { useEffect, useState } from 'react';
import {
  createCompany,
  createUser,
  getStores,
  inviteUser,
  listCompanies,
  listUsers,
  resendInvite,
  updateUser,
  type AuthUser,
  type Company,
  type ManagedUser,
  type Role,
  type Store,
} from '../api';

/**
 * Owner-only user admin: who can sign in, with what role, at which
 * store. Employees see only their own store and cannot open Billing,
 * Stores, Price Book, Commander Pull or this tab.
 */
type EmailError = { reason: 'not_configured' | 'refused' | 'unreachable'; detail?: string };

function emailFailureMessage(emailError?: EmailError): string {
  switch (emailError?.reason) {
    case 'not_configured':
      return 'Email sending is not connected yet — share this link directly';
    case 'refused':
      return "Email provider refused to send (until a domain is verified, invites only deliver to the account owner's email) — share this link directly";
    case 'unreachable':
      return 'Email provider unreachable — share this link directly';
    default:
      return 'Email could not be sent — share this link directly';
  }
}

export default function Users({ user }: { user: AuthUser }) {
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
  const [resetting, setResetting] = useState<ManagedUser | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [inviteMode, setInviteMode] = useState(true);
  const [inviteLink, setInviteLink] = useState('');
  const [companies, setCompanies] = useState<Company[]>([]);
  const [companyName, setCompanyName] = useState('');
  const [companyOwnerName, setCompanyOwnerName] = useState('');
  const [companyOwnerEmail, setCompanyOwnerEmail] = useState('');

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
    if (user.isPlatformAdmin) {
      listCompanies().then(setCompanies).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function addUser(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setInviteLink('');
    setBusy(true);
    try {
      if (inviteMode) {
        const res = await inviteUser({
          name,
          email,
          role,
          storeId: role === 'owner' ? undefined : storeId,
        });
        if (res.emailSent) {
          setNotice(
            `Invite emailed to ${email}. ${name} sets their own password from the link (works once, expires in 7 days).`,
          );
        } else {
          setNotice(
            `Invite created for ${name}. ${emailFailureMessage(res.emailError)} (works once, expires in 7 days):`,
          );
          setInviteLink(res.inviteLink);
        }
      } else {
        await createUser({
          name,
          email,
          password,
          role,
          storeId: role === 'owner' ? undefined : storeId,
        });
        setNotice(
          `${name} can now sign in as ${role === 'owner' ? 'an owner' : role === 'manager' ? 'a manager' : 'an employee'}. Share the password with them directly.`,
        );
      }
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

  async function addCompany(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setInviteLink('');
    setBusy(true);
    try {
      const res = await createCompany({
        companyName,
        ownerName: companyOwnerName,
        ownerEmail: companyOwnerEmail,
      });
      if (res.emailSent) {
        setNotice(
          `Company ${companyName} created. Invite emailed to ${companyOwnerEmail} — they set their password, then add their stores and people.`,
        );
      } else {
        setNotice(
          `Company ${companyName} created. ${emailFailureMessage(res.emailError)}:`,
        );
        setInviteLink(res.inviteLink);
      }
      setCompanyName('');
      setCompanyOwnerName('');
      setCompanyOwnerEmail('');
      setCompanies(await listCompanies());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create company');
    } finally {
      setBusy(false);
    }
  }

  async function resend(user: ManagedUser) {
    setError('');
    setNotice('');
    setInviteLink('');
    try {
      const res = await resendInvite(user.id);
      if (res.emailSent) {
        setNotice(`Fresh invite emailed to ${user.email}. The old link no longer works.`);
      } else {
        setNotice(
          `Fresh invite link for ${user.name}. ${emailFailureMessage(res.emailError)}. The old link no longer works:`,
        );
        setInviteLink(res.inviteLink);
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resend invite');
    }
  }

  async function submitReset(e: React.FormEvent) {
    e.preventDefault();
    if (!resetting) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await updateUser(resetting.id, { password: resetPassword });
      setNotice(
        `Password reset for ${resetting.name}. They are signed out everywhere — share the new password with them directly.`,
      );
      setResetting(null);
      setResetPassword('');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reset password');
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
          Managers run one store, including its prices. Employees work
          day-to-day in one store only.
        </p>
        {error && <p className="error">{error}</p>}
        {notice && <p className="notice">{notice}</p>}
        {inviteLink && (
          <p className="notice" style={{ wordBreak: 'break-all' }}>
            {inviteLink}{' '}
            <button
              className="secondary"
              onClick={() => navigator.clipboard?.writeText(inviteLink)}
            >
              Copy link
            </button>
          </p>
        )}
        <div className="table-scroll" tabIndex={0}><p className="table-scroll-hint">Scroll sideways to see all columns</p><table>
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
                <td>{u.active ? 'Active' : u.pendingInvite ? 'Invite pending' : 'Turned off'}</td>
                <td>
                  {u.lastLoginAt
                    ? new Date(u.lastLoginAt).toLocaleString()
                    : 'Never'}
                </td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  {u.pendingInvite && !u.active ? (
                    <button className="secondary" onClick={() => resend(u)}>
                      Resend invite
                    </button>
                  ) : (
                    <button
                      className="secondary"
                      onClick={() => {
                        setResetting(u);
                        setResetPassword('');
                      }}
                    >
                      Reset password
                    </button>
                  )}{' '}
                  <button className="secondary" onClick={() => toggleActive(u)}>
                    {u.active ? 'Turn off' : 'Turn on'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>

      {resetting && (
        <div className="card">
          <h2 style={{ marginTop: 0 }}>Reset password for {resetting.name}</h2>
          <p className="muted">
            Sets a new password and signs them out everywhere. Share it
            with them directly. (They can also use "Forgot password?" on
            the sign-in screen once email sending is connected.)
          </p>
          <form onSubmit={submitReset}>
            <div className="field">
              <label htmlFor="reset-password">New password (at least 8 characters)</label>
              <input
                id="reset-password"
                type="password"
                value={resetPassword}
                onChange={(e) => setResetPassword(e.target.value)}
                minLength={8}
                required
              />
            </div>
            <button className="primary" type="submit" disabled={busy}>
              {busy ? 'Resetting…' : 'Set new password'}
            </button>{' '}
            <button
              className="secondary"
              type="button"
              onClick={() => setResetting(null)}
            >
              Cancel
            </button>
          </form>
        </div>
      )}

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Add a person</h2>
        <p className="muted">
          <label>
            <input
              type="radio"
              name="add-mode"
              checked={inviteMode}
              onChange={() => setInviteMode(true)}
            />{' '}
            Invite by email — they set their own password
          </label>{' '}
          <label>
            <input
              type="radio"
              name="add-mode"
              checked={!inviteMode}
              onChange={() => setInviteMode(false)}
            />{' '}
            Set a password myself
          </label>
        </p>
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
            {!inviteMode && (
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
            )}
            <div className="field">
              <label htmlFor="user-role">Role</label>
              <select
                id="user-role"
                value={role}
                onChange={(e) => setRole(e.target.value as Role)}
              >
                <option value="employee">Employee — one store, day-to-day</option>
                <option value="manager">Manager — one store, incl. prices</option>
                <option value="owner">Owner — every store</option>
              </select>
            </div>
            {role !== 'owner' && (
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
            {busy ? 'Adding…' : inviteMode ? 'Send invite' : 'Add person'}
          </button>
        </form>
      </div>

      {user.isPlatformAdmin && (
        <div className="card">
          <h2 style={{ marginTop: 0 }}>Companies on this platform</h2>
          <p className="muted">
            Each company sees only its own stores, products and people.
            Create a company and invite its owner — they set their own
            password, then add their stores.
          </p>
          <div className="table-scroll" tabIndex={0}><p className="table-scroll-hint">Scroll sideways to see all columns</p><table>
            <thead>
              <tr>
                <th>Company</th>
                <th>Stores</th>
                <th>People</th>
                <th>Since</th>
              </tr>
            </thead>
            <tbody>
              {companies.map((c) => (
                <tr key={c.id}>
                  <td>{c.name}</td>
                  <td>{c.stores}</td>
                  <td>{c.users}</td>
                  <td>{new Date(c.createdAt).toLocaleDateString()}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
          <h3>New company</h3>
          <form onSubmit={addCompany}>
            <div className="grid two">
              <div className="field">
                <label htmlFor="company-name">Company name</label>
                <input
                  id="company-name"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="company-owner-name">Owner name</label>
                <input
                  id="company-owner-name"
                  value={companyOwnerName}
                  onChange={(e) => setCompanyOwnerName(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="company-owner-email">Owner email</label>
                <input
                  id="company-owner-email"
                  type="email"
                  value={companyOwnerEmail}
                  onChange={(e) => setCompanyOwnerEmail(e.target.value)}
                  required
                />
              </div>
            </div>
            <button className="primary" type="submit" disabled={busy}>
              {busy ? 'Creating…' : 'Create company + invite owner'}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
