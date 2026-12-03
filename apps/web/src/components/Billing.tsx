import { useEffect, useState } from 'react';
import {
  getBillingPlans,
  getSubscription,
  subscribe,
  type BillingPlan,
  type Subscription,
} from '../api';

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export default function Billing() {
  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [sub, setSub] = useState<Subscription | null>(null);
  const [prices, setPrices] = useState<Record<string, string>>({ core: '59', pro: '119' });
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const [p, s] = await Promise.all([getBillingPlans(), getSubscription()]);
      setPlans(p);
      setSub(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load billing.');
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function pick(plan: 'core' | 'pro') {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      const res = await subscribe({ plan, priceCents: Math.round(Number(prices[plan]) * 100) });
      setSub(res);
      setMessage(
        `${plan === 'core' ? 'Core' : 'Pro'} recorded at ${dollars(res.price_cents)}/month. ${res.paymentNote}`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not subscribe.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="notice">
        Billing — the plan this store is on. Subscribing records the agreed plan and monthly
        price. No card is charged here: Stripe checkout is not connected yet, so the first payment
        is collected outside the app until it is.
      </div>
      {error && <p className="error">{error}</p>}
      {message && <p>{message}</p>}
      {sub && (
        <div className="card">
          <h2>Current subscription</h2>
          <p>
            <strong>{sub.plan === 'core' ? 'Core' : 'Pro'}</strong> — {dollars(sub.price_cents)}/month
            {' · '}
            {sub.status}
            {' · '}since {new Date(sub.started_at).toLocaleDateString()}
          </p>
        </div>
      )}
      {!loaded && plans.length === 0 ? (
        <p className="muted">Loading…</p>
      ) : (
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {plans.map((plan) => (
          <div className="card" key={plan.plan} style={{ flex: '1 1 280px' }}>
            <h2>{plan.name}</h2>
            <p className="stat">{plan.priceRange}</p>
            <ul>
              {plan.features.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
            <label>
              Agreed price ${' '}
              <input
                type="number"
                min={1}
                step="1"
                value={prices[plan.plan]}
                style={{ width: 80 }}
                onChange={(e) => setPrices((prev) => ({ ...prev, [plan.plan]: e.target.value }))}
              />{' '}
              / month
            </label>
            <div style={{ marginTop: 12 }}>
              <button className="primary" onClick={() => void pick(plan.plan)} disabled={busy}>
                Subscribe to {plan.name}
              </button>
            </div>
          </div>
        ))}
      </div>
      )}
    </div>
  );
}
