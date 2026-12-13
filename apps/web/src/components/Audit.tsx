import { useEffect, useState } from 'react';
import { getAudit, type AuditEntry } from '../api';

const ACTION_LABELS: Record<string, string> = {
  'auth.setup': 'Owner account created',
  'auth.login': 'Signed in',
  'auth.login_failed': 'Failed sign-in',
  'user.created': 'User created',
  'user.updated': 'User updated',
  'user.password_reset': 'Password reset',
  'price_book.push': 'Prices pushed',
  'sales_import.confirmed': 'CSV sales imported',
};

/**
 * Owner-only activity log: sign-ins, failed sign-ins, user changes,
 * password resets and price pushes, newest first.
 */
export default function Audit() {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    getAudit()
      .then(setEntries)
      .catch((err) =>
        setError(err instanceof Error ? err.message : 'Could not load the log'),
      )
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="card">
      <h2 style={{ marginTop: 0 }}>Activity log</h2>
      <p className="muted">
        Who signed in, who changed users or passwords, and who pushed prices.
        Only owners see this.
      </p>
      {error && <p className="error">{error}</p>}
      {loading && <p className="muted">Loading…</p>}
      {!loading && entries.length === 0 && (
        <p className="muted">Nothing recorded yet.</p>
      )}
      {entries.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>What</th>
              <th>Detail</th>
              <th>Store</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td>{new Date(e.createdAt).toLocaleString()}</td>
                <td>{e.email ?? '—'}</td>
                <td>
                  <span
                    className={
                      e.action === 'auth.login_failed'
                        ? 'badge no-match'
                        : 'badge'
                    }
                  >
                    {ACTION_LABELS[e.action] ?? e.action}
                  </span>
                </td>
                <td>{e.detail ?? '—'}</td>
                <td>{e.storeName ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
