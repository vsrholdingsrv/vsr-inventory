import { useEffect, useState } from 'react';
import {
  getLotteryGames,
  createLotteryGame,
  getLotteryPacks,
  activateLotteryPack,
  sellLotteryTickets,
  settleLotteryPack,
  type LotteryGame,
  type LotteryPack,
} from '../api';

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export default function Lottery() {
  const [games, setGames] = useState<LotteryGame[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [packs, setPacks] = useState<LotteryPack[]>([]);
  const [gameNumber, setGameNumber] = useState('');
  const [gameName, setGameName] = useState('');
  const [ticketPrice, setTicketPrice] = useState('5');
  const [ticketsPerPack, setTicketsPerPack] = useState('60');
  const [gameId, setGameId] = useState('');
  const [packNumber, setPackNumber] = useState('');
  const [sellPackId, setSellPackId] = useState('');
  const [sellQty, setSellQty] = useState('1');
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const [g, p] = await Promise.all([getLotteryGames(), getLotteryPacks()]);
      setGames(g);
      setPacks(p);
      if (g.length > 0 && !gameId) setGameId(g[0].id);
      const active = p.find((x) => x.status === 'active');
      if (active && !sellPackId) setSellPackId(active.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load lottery data.');
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function addGame() {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      await createLotteryGame({
        gameNumber: gameNumber.trim(),
        name: gameName.trim(),
        ticketPriceCents: Math.round(Number(ticketPrice) * 100),
        ticketsPerPack: Number(ticketsPerPack),
      });
      setMessage(`Game ${gameNumber.trim()} registered.`);
      setGameNumber('');
      setGameName('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not add the game.');
    } finally {
      setBusy(false);
    }
  }

  async function activate() {
    setError(null);
    setMessage(null);
    if (!gameId || !packNumber.trim()) {
      setError('Pick a game and enter the pack number.');
      return;
    }
    setBusy(true);
    try {
      await activateLotteryPack({ gameId, packNumber: packNumber.trim() });
      setMessage(`Pack ${packNumber.trim()} activated.`);
      setPackNumber('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not activate the pack.');
    } finally {
      setBusy(false);
    }
  }

  async function sell() {
    setError(null);
    setMessage(null);
    if (!sellPackId) return;
    setBusy(true);
    try {
      const res = await sellLotteryTickets(sellPackId, Number(sellQty));
      setMessage(
        `Sold — pack now at ${res.ticketsSold} tickets sold, ${dollars(res.soldValueCents)} in sales.`,
      );
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not record the sale.');
    } finally {
      setBusy(false);
    }
  }

  async function settle(pack: LotteryPack) {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      const res = await settleLotteryPack(pack.id);
      setMessage(
        `Pack ${pack.pack_number} settled — ${dollars(res.soldValueCents)} in ticket sales to reconcile in the daily close.`,
      );
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not settle the pack.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="notice">
        Lottery — games, packs, tickets sold and settlements. A pack tracks what is left and
        what it is worth; settling a pack closes it and hands its sales value to the daily close.
      </div>
      {error && <p className="error">{error}</p>}
      {message && <p>{message}</p>}
      <div className="card">
        <h2>Games</h2>
        {!loaded ? (
          <p className="muted">Loading…</p>
        ) : games.length === 0 ? (
          <p className="muted">No games registered yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Game</th>
                <th>Name</th>
                <th>Ticket</th>
                <th>Per pack</th>
              </tr>
            </thead>
            <tbody>
              {games.map((g) => (
                <tr key={g.id}>
                  <td>{g.game_number}</td>
                  <td>{g.name}</td>
                  <td>{dollars(g.ticket_price_cents)}</td>
                  <td>{g.tickets_per_pack}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
          <input value={gameNumber} onChange={(e) => setGameNumber(e.target.value)} placeholder="Game number" />
          <input value={gameName} onChange={(e) => setGameName(e.target.value)} placeholder="Game name" />
          <label>
            Ticket ${' '}
            <input type="number" min={0} step="0.01" value={ticketPrice} style={{ width: 70 }} onChange={(e) => setTicketPrice(e.target.value)} />
          </label>
          <label>
            Per pack{' '}
            <input type="number" min={1} value={ticketsPerPack} style={{ width: 70 }} onChange={(e) => setTicketsPerPack(e.target.value)} />
          </label>
          <button className="primary" onClick={() => void addGame()} disabled={busy}>
            Register game
          </button>
        </div>
      </div>
      <div className="card">
        <h2>Packs</h2>
        {!loaded ? (
          <p className="muted">Loading…</p>
        ) : packs.length === 0 ? (
          <p className="muted">No packs activated yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Pack</th>
                <th>Game</th>
                <th>Sold</th>
                <th>Left</th>
                <th>Value sold</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {packs.map((p) => (
                <tr key={p.id}>
                  <td>{p.pack_number}</td>
                  <td>
                    {p.game_name} ({p.game_number})
                  </td>
                  <td>{p.tickets_sold}</td>
                  <td>{p.tickets_remaining}</td>
                  <td>{dollars(p.sold_value_cents)}</td>
                  <td>{p.status}</td>
                  <td>
                    {p.status === 'active' && (
                      <button className="secondary" onClick={() => void settle(p)} disabled={busy}>
                        Settle
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
          <select value={gameId} onChange={(e) => setGameId(e.target.value)}>
            {games.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name} ({g.game_number})
              </option>
            ))}
          </select>
          <input value={packNumber} onChange={(e) => setPackNumber(e.target.value)} placeholder="Pack number" />
          <button className="primary" onClick={() => void activate()} disabled={busy}>
            Activate pack
          </button>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
          <select value={sellPackId} onChange={(e) => setSellPackId(e.target.value)}>
            {packs
              .filter((p) => p.status === 'active')
              .map((p) => (
                <option key={p.id} value={p.id}>
                  Pack {p.pack_number} — {p.game_name}
                </option>
              ))}
          </select>
          <label>
            Tickets sold{' '}
            <input type="number" min={1} value={sellQty} style={{ width: 70 }} onChange={(e) => setSellQty(e.target.value)} />
          </label>
          <button className="primary" onClick={() => void sell()} disabled={busy || !sellPackId}>
            Record sale
          </button>
        </div>
      </div>
    </div>
  );
}
