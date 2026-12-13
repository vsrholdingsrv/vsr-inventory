import { useEffect, useState } from 'react';
import { request, saveText } from '../api';
export default function PurchaseOrderReview({
  id,
  onDone,
}: {
  id: string;
  onDone: () => void;
}) {
  const [data, setData] = useState<{
      filename: string;
      content: string;
      email: string | null;
    } | null>(null),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [note, setNote] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    void request<{ filename: string; content: string; email: string | null }>(
      `/api/ordering/purchase-orders/${id}/export`,
    )
      .then(setData)
      .catch((e) => setError(e.message));
  }, [id]);
  async function action(path: string, body: unknown = {}) {
    setBusy(true);
    setError('');
    try {
      const r = await request<{ message?: string }>(
        `/api/ordering/purchase-orders/${id}/${path}`,
        { method: 'POST', body: JSON.stringify(body) },
      );
      setMessage(r.message ?? 'Order updated.');
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="card">
      <h3>Review purchase order</h3>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {data && (
        <>
          <p>
            Recipient:{' '}
            <strong>
              {data.email ?? 'No email address—edit the vendor first'}
            </strong>
          </p>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{data.content}</pre>
          <div className="actions">
            <button onClick={() => saveText(data.filename, data.content)}>
              Export order
            </button>
            <button
              className="primary"
              disabled={busy || !data.email}
              onClick={() => void action('send')}
            >
              Send this order by email
            </button>
            <button disabled={busy} onClick={() => void action('cancel')}>
              Cancel unsent draft
            </button>
          </div>
          <p className="muted">
            Email requires the owner’s SMTP configuration. If delivery is
            uncertain, check the mail provider before recording an outcome. An
            in-progress send can be reviewed after 10 minutes.
          </p>
          <label>
            External delivery / verification note
            <input
              value={note}
              minLength={5}
              onChange={(e) => setNote(e.target.value)}
              placeholder="How and when was this order delivered or verified?"
            />
          </label>
          <div className="actions">
            <button
              disabled={busy || note.trim().length < 5}
              onClick={() =>
                void action('delivery-review', { delivered: true, note })
              }
            >
              Record verified delivery
            </button>
            <button
              disabled={busy || note.trim().length < 5}
              onClick={() =>
                void action('delivery-review', { delivered: false, note })
              }
            >
              Verified not sent — allow retry
            </button>
          </div>
        </>
      )}
    </div>
  );
}
