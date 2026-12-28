import { useEffect, useState } from "react";
import {
  getBillingPlans,
  getSubscription,
  subscribe,
  hosted,
  type Hosted,
  type BillingPlan,
  type Subscription,
} from "../api";

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export default function Billing() {
  const [online, setOnline] = useState<Hosted>();
  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [sub, setSub] = useState<Subscription | null>(null);
  const [prices, setPrices] = useState<Record<string, string>>({
    core: "59",
    pro: "119",
  });
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const [p, s, h] = await Promise.all([
        getBillingPlans(),
        getSubscription(),
        hosted("status"),
      ]);
      setOnline(h);
      setPlans(p);
      setSub(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load billing.");
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function pick(plan: "core" | "pro") {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      if (online?.mode) {
        const result = await hosted(
          online.manage ? "portal" : "checkout",
          plan,
        );
        if (!result.url) throw new Error("No checkout link available.");
        window.location.assign(result.url);
        return;
      }
      const res = await subscribe({
        plan,
        priceCents: Math.round(Number(prices[plan]) * 100),
      });
      setSub(res);
      setMessage(
        `${plan === "core" ? "Core" : "Pro"} recorded at ${dollars(res.price_cents)}/month. ${res.paymentNote}`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not subscribe.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="notice">
        {online?.mode ? (
          <>
            Stripe{" "}
            {online.mode === "test"
              ? "test mode • no real charges"
              : "monthly billing"}{" "}
            · {online.plan} {online.status ?? "No checkout started"}. Review the
            final price on Stripe.
          </>
        ) : (
          "Manual billing. Recording a plan does not charge a card."
        )}
        {online && (
          <p>
            Email settings {online.email ? "present" : "missing"} · Cloud
            invoice reader settings {online.cloudReader ? "present" : "missing"}
          </p>
        )}
        {online?.manage && (
          <button
            disabled={busy}
            onClick={() => void pick(online.plan ?? "core")}
          >
            Manage subscription
          </button>
        )}
      </div>
      {error && <p className="error">{error}</p>}
      {message && <p>{message}</p>}
      {sub && !online?.mode && (
        <div className="card">
          <h2>Recorded agreement</h2>
          <p>
            <strong>{sub.plan === "core" ? "Core" : "Pro"}</strong> —{" "}
            {dollars(sub.price_cents)}/month
            {" · "}
            {sub.status}
            {" · "}since {new Date(sub.started_at).toLocaleDateString()}
          </p>
        </div>
      )}
      {!loaded && plans.length === 0 ? (
        <p className="muted">Loading…</p>
      ) : (
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          {!online?.manage &&
            plans.map((plan) => (
              <div
                className="card"
                key={plan.plan}
                style={{ flex: "1 1 280px" }}
              >
                <h2>{plan.name}</h2>
                {!online?.mode && <p className="stat">{plan.priceRange}</p>}
                <ul>
                  {plan.features.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
                {!online?.mode && (
                  <label>
                    Agreed price ${" "}
                    <input
                      type="number"
                      min={1}
                      step="1"
                      value={prices[plan.plan]}
                      style={{ width: 80 }}
                      onChange={(e) =>
                        setPrices((prev) => ({
                          ...prev,
                          [plan.plan]: e.target.value,
                        }))
                      }
                    />{" "}
                    / month
                  </label>
                )}
                <div style={{ marginTop: 12 }}>
                  <button
                    className="primary"
                    onClick={() => void pick(plan.plan)}
                    disabled={
                      busy ||
                      !online ||
                      (online.pending && online.plan !== plan.plan)
                    }
                  >
                    {online?.mode
                      ? online.pending && online.plan === plan.plan
                        ? "Resume checkout"
                        : "Review on Stripe"
                      : "Record " + plan.name}
                  </button>
                </div>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
