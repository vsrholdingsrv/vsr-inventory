import { useEffect, useState } from 'react';
import {
  getAuthStatus,
  login,
  setupOwner,
  type AuthUser,
} from '../api';

/**
 * Sign-in screen. On a fresh install (no accounts yet) it becomes the
 * one-time owner setup: the first person creates the owner account,
 * then adds employees from the Users tab. There is no public sign-up.
 */
export default function Login({
  onSignedIn,
}: {
  onSignedIn: (user: AuthUser) => void;
}) {
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getAuthStatus()
      .then((s) => setNeedsSetup(s.needsSetup))
      .catch(() =>
        setError('Cannot reach the server. It may be waking up — try again in a few seconds.'),
      );
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const user = needsSetup
        ? await setupOwner({ name, email, password })
        : await login(email, password);
      onSignedIn(user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <div className="card login-card">
        <h1>VSR Inventory</h1>
        <p className="muted">
          Ledger-based inventory for Verifone Commander convenience stores.
        </p>
        {needsSetup === null && !error && <p className="muted">Loading…</p>}
        {needsSetup && (
          <div className="notice">
            <strong>First run.</strong> Create the owner account to get
            started. You will add employee logins from the Users tab.
          </div>
        )}
        <form onSubmit={submit}>
          {needsSetup && (
            <div className="field">
              <label htmlFor="login-name">Your name</label>
              <input
                id="login-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="name"
                required
              />
            </div>
          )}
          <div className="field">
            <label htmlFor="login-email">Email</label>
            <input
              id="login-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="login-password">Password</label>
            <input
              id="login-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={needsSetup ? 'new-password' : 'current-password'}
              minLength={needsSetup ? 8 : undefined}
              required
            />
            {needsSetup && (
              <p className="muted">At least 8 characters. This is your owner password — keep it safe.</p>
            )}
          </div>
          {error && <p className="error">{error}</p>}
          <button className="primary" type="submit" disabled={busy || needsSetup === null}>
            {busy
              ? 'Please wait…'
              : needsSetup
                ? 'Create owner account'
                : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  );
}
