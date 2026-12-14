import { useEffect, useState } from 'react';
import { listLeads, type Lead } from '../api';

export default function Leads() {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    listLeads()
      .then(setLeads)
      .catch((err) =>
        setError(err instanceof Error ? err.message : 'Could not load leads'),
      );
  }, []);

  return (
    <div>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Website enquiries</h2>
        <p className="muted">
          Messages from the contact form on the public website, newest first.
        </p>
        {error && <p className="error">{error}</p>}
        {leads.length === 0 && !error && (
          <p className="muted">No enquiries yet.</p>
        )}
        {leads.map((lead) => (
          <div key={lead.id} style={{ borderTop: '1px solid var(--border, #ddd)', padding: '12px 0' }}>
            <strong>{lead.name}</strong>
            {lead.store ? <span className="muted"> · {lead.store}</span> : null}
            <span className="muted">
              {' '}· {new Date(lead.created_at).toLocaleString()}
            </span>
            <div className="muted">
              {lead.email && <span>{lead.email} </span>}
              {lead.phone && <span>{lead.phone}</span>}
            </div>
            <p style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>{lead.message}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
