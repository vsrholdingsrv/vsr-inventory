import { useEffect, useState } from 'react';
import {
  getFuelTanks,
  createFuelTank,
  recordFuelDelivery,
  recordFuelReading,
  type FuelTank,
} from '../api';

export default function Fuel() {
  const [tanks, setTanks] = useState<FuelTank[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [grade, setGrade] = useState('Regular');
  const [capacity, setCapacity] = useState('10000');
  const [current, setCurrent] = useState('5000');
  const [tankId, setTankId] = useState('');
  const [bol, setBol] = useState('');
  const [supplier, setSupplier] = useState('');
  const [gallons, setGallons] = useState('');
  const [cost, setCost] = useState('');
  const [reading, setReading] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const list = await getFuelTanks();
      setTanks(list);
      if (list.length > 0 && !tankId) setTankId(list[0].id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load tanks.');
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function addTank() {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      await createFuelTank({
        grade: grade.trim(),
        capacityGallons: Number(capacity),
        currentGallons: Number(current),
      });
      setMessage(`Tank ${grade.trim()} added.`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not add the tank.');
    } finally {
      setBusy(false);
    }
  }

  async function addDelivery() {
    setError(null);
    setMessage(null);
    if (!tankId || !gallons) {
      setError('Pick a tank and enter the gallons delivered.');
      return;
    }
    setBusy(true);
    try {
      const res = await recordFuelDelivery({
        tankId,
        gallons: Number(gallons),
        costCents: Math.round(Number(cost || 0) * 100),
        bolNumber: bol || undefined,
        supplier: supplier || undefined,
      });
      setMessage(`Delivery recorded — tank now at ${res.newLevel} gal.`);
      setGallons('');
      setBol('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not record the delivery.');
    } finally {
      setBusy(false);
    }
  }

  async function addReading() {
    setError(null);
    setMessage(null);
    if (!tankId || !reading) {
      setError('Pick a tank and enter the gauge reading.');
      return;
    }
    setBusy(true);
    try {
      const res = await recordFuelReading({ tankId, gallons: Number(reading) });
      const v = res.varianceGallons;
      setMessage(
        `Gauge reading recorded — variance ${v >= 0 ? '+' : ''}${v} gal against the book level.`,
      );
      setReading('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not record the reading.');
    } finally {
      setBusy(false);
    }
  }

  const pct = (t: FuelTank) =>
    Math.round((Number(t.current_gallons) / Number(t.capacity_gallons)) * 100);

  return (
    <div>
      <div className="notice">
        Fuel — tanks, deliveries (BOL) and gauge readings. A delivery adds gallons to the tank;
        a gauge reading sets the book level and reports the variance, so shrinkage shows up.
      </div>
      {error && <p className="error">{error}</p>}
      {message && <p>{message}</p>}
      <div className="card">
        <h2>Tanks</h2>
        {!loaded ? (
          <p className="muted">Loading…</p>
        ) : tanks.length === 0 ? (
          <p className="muted">No tanks yet — add one below.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Grade</th>
                <th>Current</th>
                <th>Capacity</th>
                <th>Full</th>
              </tr>
            </thead>
            <tbody>
              {tanks.map((t) => (
                <tr key={t.id}>
                  <td>{t.grade}</td>
                  <td>{Number(t.current_gallons).toLocaleString()} gal</td>
                  <td>{Number(t.capacity_gallons).toLocaleString()} gal</td>
                  <td>{pct(t)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="card">
        <h2>Add a tank</h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input value={grade} onChange={(e) => setGrade(e.target.value)} placeholder="Grade, e.g. Regular" />
          <label>
            Capacity (gal){' '}
            <input type="number" min={1} value={capacity} style={{ width: 100 }} onChange={(e) => setCapacity(e.target.value)} />
          </label>
          <label>
            Current (gal){' '}
            <input type="number" min={0} value={current} style={{ width: 100 }} onChange={(e) => setCurrent(e.target.value)} />
          </label>
          <button className="primary" onClick={() => void addTank()} disabled={busy}>
            Add tank
          </button>
        </div>
      </div>
      <div className="card">
        <h2>Record a delivery (BOL)</h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <select value={tankId} onChange={(e) => setTankId(e.target.value)}>
            {tanks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.grade}
              </option>
            ))}
          </select>
          <input value={bol} onChange={(e) => setBol(e.target.value)} placeholder="BOL number" />
          <input value={supplier} onChange={(e) => setSupplier(e.target.value)} placeholder="Supplier" />
          <label>
            Gallons{' '}
            <input type="number" min={0} step="0.01" value={gallons} style={{ width: 100 }} onChange={(e) => setGallons(e.target.value)} />
          </label>
          <label>
            Cost ${' '}
            <input type="number" min={0} step="0.01" value={cost} style={{ width: 100 }} onChange={(e) => setCost(e.target.value)} />
          </label>
          <button className="primary" onClick={() => void addDelivery()} disabled={busy}>
            Record delivery
          </button>
        </div>
      </div>
      <div className="card">
        <h2>Gauge reading</h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <select value={tankId} onChange={(e) => setTankId(e.target.value)}>
            {tanks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.grade}
              </option>
            ))}
          </select>
          <label>
            Gallons on the gauge{' '}
            <input type="number" min={0} step="0.01" value={reading} style={{ width: 100 }} onChange={(e) => setReading(e.target.value)} />
          </label>
          <button className="primary" onClick={() => void addReading()} disabled={busy}>
            Record reading
          </button>
        </div>
      </div>
    </div>
  );
}
