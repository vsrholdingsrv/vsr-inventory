import { useEffect, useState } from 'react';
import { Logo } from './Logo';
import {
  acceptInvite,
  forgotPassword,
  getAuthStatus,
  login,
  resetPassword,
  setupOwner,
  tokenInfo,
  type AuthUser,
} from '../api';

/**
 * Sign-in screen. Modes:
 * - First run (no accounts): one-time owner setup. No public sign-up.
 * - Normal sign-in, with a "Forgot password?" link.
 * - Opened from a reset/invite link (?reset=… / ?invite=…): set a
 *   new password. Invite acceptance signs the person straight in.
 */
export default function Login({
  onSignedIn,
}: {
  onSignedIn: (user: AuthUser) => void;
}) {
  const params = new URLSearchParams(window.location.search);
  const linkToken = params.get('reset') ?? params.get('invite');

  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  const [mode, setMode] = useState<'signin' | 'forgot' | 'setpassword'>(
    linkToken ? 'setpassword' : 'signin',
  );
  const [linkInfo, setLinkInfo] = useState<{
    valid: boolean;
    purpose?: 'reset' | 'invite';
    email?: string;
    name?: string;
  } | null>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const [attempt, setAttempt] = useState(0);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (mode === 'setpassword' && linkToken) {
      tokenInfo(linkToken)
        .then(setLinkInfo)
        .catch(() => setLinkInfo({ valid: false }));
      return;
    }
    if (mode !== 'signin') return;
    const controller = new AbortController();
    let active = true;
    setOffline(false);
    const timeout = window.setTimeout(() => controller.abort(), 45000);
    getAuthStatus(controller.signal)
      .then((s) => { if (active) setNeedsSetup(s.needsSetup); })
      .catch(() => { if (active) setOffline(true); })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      active = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [mode, linkToken, attempt]);

  function clearLinkParams() {
    window.history.replaceState({}, '', window.location.pathname);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy(true);
    try {
      if (mode === 'forgot') {
        const res = await forgotPassword(email);
        setNotice(
          res.mailConfigured
            ? res.message
            : 'If that email has an account, ask the owner to reset your password from the Users tab — email sending is not connected yet.',
        );
        return;
      }
      if (mode === 'setpassword' && linkToken && linkInfo?.valid) {
        if (password !== confirm) {
          setError('Passwords do not match');
          return;
        }
        if (linkInfo.purpose === 'invite') {
          const user = await acceptInvite(linkToken, password);
          clearLinkParams();
          onSignedIn(user);
        } else {
          await resetPassword(linkToken, password);
          clearLinkParams();
          setMode('signin');
          setPassword('');
          setConfirm('');
          setEmail(linkInfo.email ?? '');
          setNotice('Password updated. Sign in with your new password.');
        }
        return;
      }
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
        <h1><Logo /></h1>
        <p className="muted">
          Ledger-based inventory for Verifone Commander convenience stores.
        </p>

        {mode === 'setpassword' && (
          <>
            {linkInfo === null && <p className="muted">Checking your link…</p>}
            {linkInfo && !linkInfo.valid && (
              <>
                <p className="error">
                  This link is invalid or expired. Links work once — ask for a
                  new one.
                </p>
                <button
                  className="secondary"
                  onClick={() => {
                    clearLinkParams();
                    setMode('signin');
                  }}
                >
                  Go to sign in
                </button>
              </>
            )}
            {linkInfo?.valid && (
              <form onSubmit={submit}>
                <div className="notice">
                  {linkInfo.purpose === 'invite' ? (
                    <>
                      <strong>Welcome{linkInfo.name ? `, ${linkInfo.name}` : ''}.</strong>{' '}
                      Choose a password for {linkInfo.email} to finish setting
                      up your account.
                    </>
                  ) : (
                    <>
                      <strong>Reset password</strong> for {linkInfo.email}.
                    </>
                  )}
                </div>
                <div className="field">
                  <label htmlFor="new-password">New password</label>
                  <input
                    id="new-password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="new-password"
                    minLength={8}
                    required
                  />
                  <p className="muted">At least 8 characters.</p>
                </div>
                <div className="field">
                  <label htmlFor="confirm-password">Confirm password</label>
                  <input
                    id="confirm-password"
                    type="password"
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                    autoComplete="new-password"
                    minLength={8}
                    required
                  />
                </div>
                {error && <p className="error">{error}</p>}
                <button className="primary" type="submit" disabled={busy}>
                  {busy
                    ? 'Please wait…'
                    : linkInfo.purpose === 'invite'
                      ? 'Set password and sign in'
                      : 'Set new password'}
                </button>
              </form>
            )}
          </>
        )}

        {mode === 'forgot' && (
          <form onSubmit={submit}>
            <div className="notice">
              <strong>Forgot password?</strong> Enter your email and we will
              send a reset link. It works once and expires in 1 hour.
            </div>
            <div className="field">
              <label htmlFor="forgot-email">Email</label>
              <input
                id="forgot-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
                required
              />
            </div>
            {error && <p className="error">{error}</p>}
            {notice && <div className="notice">{notice}</div>}
            <button className="primary" type="submit" disabled={busy}>
              {busy ? 'Please wait…' : 'Send reset link'}
            </button>
            <p>
              <button
                type="button"
                className="linklike"
                onClick={() => {
                  setMode('signin');
                  setError('');
                  setNotice('');
                }}
              >
                Back to sign in
              </button>
            </p>
          </form>
        )}

        {mode === 'signin' && (
          <>
            {needsSetup === null && (offline ? (
              <div role="alert">The server did not respond. Your entries are still here.{' '}
                <button type="button" onClick={() => setAttempt((n) => n + 1)}>Retry connection</button>
              </div>
            ) : <p role="status" className="muted">Connecting to your store… You can enter your details while the server starts.</p>)}
            {needsSetup && (
              <div className="notice">
                <strong>First run.</strong> Create the owner account to get
                started. You will add employee logins from the Users tab.
              </div>
            )}
            {notice && <div className="notice">{notice}</div>}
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
              <button className="primary" type="submit" disabled={busy}>
                {busy
                  ? 'Please wait…'
                  : needsSetup
                    ? 'Create owner account'
                    : 'Sign in'}
              </button>
              {!needsSetup && (
                <p>
                  <button
                    type="button"
                    className="linklike"
                    onClick={() => {
                      setMode('forgot');
                      setError('');
                      setNotice('');
                    }}
                  >
                    Forgot password?
                  </button>
                </p>
              )}
            </form>
          </>
        )}
      </div>
    </div>
  );
}
