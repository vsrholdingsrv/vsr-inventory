import { useEffect, useState } from 'react';
import { getDailyCloses, createDailyClose, type DailyClose } from '../api';

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const today = () => new Date().toISOString().slice(0, 10);

export default function DailyClose() {
  const [closes, setCloses] = useState<DailyClose[]>([]);
  const [loaded, setLoaded] = useState(false);

  // Close dates are stored as midnight UTC ("2026-11-30T00:00:00.000Z").
  // Format the date part directly — parsing it as a Date shifts it to the
  // previous day in US timezones.
  function formatDate(iso: string) {
    const [y, m, d] = iso.slice(0, 10).split('-');
    return `${m}/${d}/${y}`;
  }
  const [closeDate, setCloseDate] = useState(today());
  const [cash, setCash] = useState('');
  const [card, setCard] = useState('');
  const [lottery, setLottery] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      setCloses(await getDailyCloses());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load daily closes.');
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function close() {
    setError(null);
    setMessage(null);
    if (!cash) {
      setError('Count the cash drawer and enter the counted cash.');
      return;
    }
    setBusy(true);
    try {
      const res = await createDailyClose({
        closeDate,
        countedCashCents: Math.round(Number(cash) * 100),
        cardCents: Math.round(Number(card || 0) * 100),
        lotteryCents: Math.round(Number(lottery || 0) * 100),
        notes: notes || undefined,
      });
      const over = res.over_short_cents;
      setMessage(
        `Day closed — expected ${dollars(res.expected_sales_cents)}, over/short ${over >= 0 ? '+' : ''}${dollars(over)}.`,
      );
      setCash('');
      setCard('');
      setLottery('');
      setNotes('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not close the day.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="notice">
        Daily Close — expected merchandise sales come from CSV imports for the
        selected UTC date. Simulated transactions are excluded. Cash and card
        amounts should cover the same merchandise sales, excluding tax, fuel,
        and lottery. Import the complete day's sales before closing.
      </div>
      {error && <p className="error">{error}</p>}
      {message && <p>{message}</p>}
      <div className="card">
        <h2>Close a day</h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            type="date"
            value={closeDate}
            onChange={(e) => setCloseDate(e.target.value)}
          />
          <label>
            Counted cash ${' '}
            <input
              type="number"
              min={0}
              step="0.01"
              value={cash}
              style={{ width: 100 }}
              onChange={(e) => setCash(e.target.value)}
            />
          </label>
          <label>
            Card ${' '}
            <input
              type="number"
              min={0}
              step="0.01"
              value={card}
              style={{ width: 100 }}
              onChange={(e) => setCard(e.target.value)}
            />
          </label>
          <label>
            Lottery ${' '}
            <input
              type="number"
              min={0}
              step="0.01"
              value={lottery}
              style={{ width: 100 }}
              onChange={(e) => setLottery(e.target.value)}
            />
          </label>
          <input
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Notes (optional)"
          />
          <button
            className="primary"
            onClick={() => void close()}
            disabled={busy}
          >
            Close day
          </button>
        </div>
      </div>
      <div className="card">
        <h2>Past closes</h2>
        {!loaded ? (
          <p className="muted">Loading…</p>
        ) : closes.length === 0 ? (
          <p className="muted">No days closed yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Expected sales</th>
                <th>Counted cash</th>
                <th>Card</th>
                <th>Over / short</th>
              </tr>
            </thead>
            <tbody>
              {closes.map((c) => (
                <tr key={c.id}>
                  <td>{formatDate(c.close_date)}</td>
                  <td>{dollars(c.expected_sales_cents)}</td>
                  <td>{dollars(c.counted_cash_cents)}</td>
                  <td>{dollars(c.card_cents)}</td>
                  <td
                    style={{
                      color: c.over_short_cents < 0 ? 'red' : 'inherit',
                    }}
                  >
                    {c.over_short_cents >= 0 ? '+' : ''}
                    {dollars(c.over_short_cents)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
