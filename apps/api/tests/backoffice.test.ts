/**
 * backoffice.test.ts — regression tests for the v0.2.0 back-office routes.
 *
 * Same pattern as routes.test.ts: real Express routers with a fake pg Pool,
 * so they exercise the SQL the routes actually send (no live database).
 * Endpoints that run inside withTransaction (module pool) are verified live
 * instead — the fake pool cannot stand in for a transaction client.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { type Express } from 'express';
import type { Pool } from 'pg';
import { promotionsRouter } from '../src/routes/promotions';
import { fuelRouter } from '../src/routes/fuel';
import { lotteryRouter } from '../src/routes/lottery';
import { orderingRouter } from '../src/routes/ordering';
import { dailyCloseRouter } from '../src/routes/dailyClose';
import { billingRouter } from '../src/routes/billing';

const STORE_ID = '4be72c43-e888-4845-8fa0-38fd718312cc';
const PRODUCT_ID = '04900005-0103-4000-8000-000000000001';
const PROMO_ID = '11111111-2222-3333-4444-555555555555';

interface FakeQuery {
  sql: string;
  params: unknown[];
}

function fakePool(handlers: Array<(q: FakeQuery) => { rows: unknown[] } | null>): {
  pool: Pool;
  seen: FakeQuery[];
} {
  const seen: FakeQuery[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      const q = { sql, params };
      seen.push(q);
      for (const h of handlers) {
        const out = h(q);
        if (out) return out;
      }
      return { rows: [] };
    },
    connect: async () => {
      throw new Error('fake pool has no client connections');
    },
  } as unknown as Pool;
  return { pool, seen };
}

const PROMO_ROW = {
  id: PROMO_ID,
  store_id: STORE_ID,
  product_id: PRODUCT_ID,
  name: '2 for $5',
  type: 'multibuy',
  buy_qty: 2,
  free_qty: 0,
  pay_cents: 500,
  pct_off: null,
  starts_at: null,
  ends_at: null,
  active: true,
};

describe('back-office routes with a fake pool (0.2.0)', () => {
  let app: Express;
  let server: ReturnType<Express['listen']>;
  let base = '';
  const grades = new Set<string>();

  beforeAll(async () => {
    const { pool } = fakePool([
      // tenancy: store-in-company check (billing subscribe)
      (q) =>
        q.sql.includes('FROM stores WHERE id = $1::uuid AND company_id')
          ? { rows: [{ id: STORE_ID }] }
          : null,
      // promotions: create + list + quote
      (q) =>
        q.sql.includes('INSERT INTO promotions')
          ? { rows: [{ ...PROMO_ROW }] }
          : null,
      (q) =>
        q.sql.includes('FROM promotions WHERE store_id')
          ? { rows: [{ ...PROMO_ROW }] }
          : null,
      // fuel: tanks list + create (stateful grade set)
      (q) => {
        if (q.sql.includes('FROM fuel_tanks t WHERE')) {
          return {
            rows: [...grades].map((g) => ({
              id: 'tank-1',
              store_id: STORE_ID,
              grade: g,
              capacity_gallons: '10000',
              current_gallons: '5000',
              last_reading_gallons: null,
              last_reading_at: null,
            })),
          };
        }
        return null;
      },
      (q) => {
        if (q.sql.includes('INSERT INTO fuel_tanks')) {
          const grade = String(q.params[1]);
          if (grades.has(grade)) return { rows: [] };
          grades.add(grade);
          return {
            rows: [
              {
                id: 'tank-1',
                store_id: STORE_ID,
                grade,
                capacity_gallons: q.params[2],
                current_gallons: q.params[3],
              },
            ],
          };
        }
        return null;
      },
      // lottery: games + packs
      (q) =>
        q.sql.includes('INSERT INTO lottery_games')
          ? {
              rows: [
                {
                  id: 'game-1',
                  game_number: 'MI-100',
                  name: 'Cashword',
                  ticket_price_cents: 500,
                  tickets_per_pack: 60,
                },
              ],
            }
          : null,
      (q) =>
        q.sql.includes('FROM lottery_packs p')
          ? {
              rows: [
                {
                  id: 'pack-1',
                  store_id: STORE_ID,
                  game_number: 'MI-100',
                  game_name: 'Cashword',
                  ticket_price_cents: 500,
                  tickets_per_pack: 60,
                  tickets_sold: 10,
                  tickets_remaining: 50,
                  remaining_value_cents: 25000,
                  sold_value_cents: 5000,
                  status: 'active',
                },
              ],
            }
          : null,
      // ordering: suppliers + PO list
      (q) =>
        q.sql.includes('INSERT INTO suppliers')
          ? { rows: [{ id: 'sup-1', name: 'Core-Mark', contact: null, phone: null, email: null }] }
          : null,
      (q) =>
        q.sql.includes('FROM purchase_orders po')
          ? {
              rows: [
                {
                  id: 'po-1',
                  store_id: STORE_ID,
                  supplier_name: 'Core-Mark',
                  status: 'draft',
                  total_cost_cents: 11000,
                  line_count: 2,
                },
              ],
            }
          : null,
      // daily close: expected sales from POS transactions, then insert
      (q) =>
        q.sql.includes('FROM pos_transactions')
          ? {
              rows: [
                { expected_sales_cents: 25000, discount_cents: 150, transaction_count: 12 },
              ],
            }
          : null,
      (q) =>
        q.sql.includes('INSERT INTO daily_closes')
          ? {
              rows: [
                {
                  id: 'close-1',
                  store_id: STORE_ID,
                  close_date: '2026-12-01',
                  expected_sales_cents: 25000,
                  counted_cash_cents: 15000,
                  card_cents: 9850,
                  lottery_cents: 0,
                  over_short_cents: -150,
                  notes: null,
                },
              ],
            }
          : null,
      // billing: subscribe upsert
      (q) =>
        q.sql.includes('INSERT INTO subscriptions')
          ? {
              rows: [
                {
                  id: 'sub-1',
                  store_id: STORE_ID,
                  plan: 'pro',
                  price_cents: 11900,
                  status: 'active',
                },
              ],
            }
          : null,
      (q) =>
        q.sql.includes('FROM subscriptions WHERE store_id')
          ? {
              rows: [
                {
                  id: 'sub-1',
                  store_id: STORE_ID,
                  plan: 'pro',
                  price_cents: 11900,
                  status: 'active',
                },
              ],
            }
          : null,
    ]);
    app = express();
    app.use(express.json());
    app.use('/api/promotions', promotionsRouter(pool));
    app.use('/api/fuel', fuelRouter(pool));
    app.use('/api/lottery', lotteryRouter(pool));
    app.use('/api/ordering', orderingRouter(pool));
    app.use('/api/daily-closes', dailyCloseRouter(pool));
    app.use('/api/billing', billingRouter(pool));
    app.use(
      (
        err: Error,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res.status(500).json({ error: 'Internal server error' });
      },
    );
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('POST /api/promotions creates a multibuy deal', async () => {
    const res = await fetch(`${base}/api/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId: STORE_ID,
        productId: PRODUCT_ID,
        name: '2 for $5',
        type: 'multibuy',
        buyQty: 2,
        payCents: 500,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { name: string; type: string };
    expect(body.name).toBe('2 for $5');
    expect(body.type).toBe('multibuy');
  });

  it('POST /api/promotions/quote prices 4 units at 2-for-$5 as $10.00', async () => {
    const res = await fetch(`${base}/api/promotions/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId: STORE_ID,
        lines: [{ productId: PRODUCT_ID, qty: 4, unitPriceCents: 299 }],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { totalCents: number; discountCents: number };
    expect(body.totalCents).toBe(1000);
    expect(body.discountCents).toBe(196);
  });

  it('POST /api/promotions without payCents for a multibuy returns 400', async () => {
    const res = await fetch(`${base}/api/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId: STORE_ID,
        productId: PRODUCT_ID,
        name: '2 for $5',
        type: 'multibuy',
        buyQty: 2,
      }),
    });
    expect(res.status).toBe(400);
  });

  it('POST /api/fuel/tanks creates a tank; a second tank of the same grade returns 409', async () => {
    const payload = {
      storeId: STORE_ID,
      grade: 'Regular',
      capacityGallons: 10000,
      currentGallons: 5000,
    };
    const first = await fetch(`${base}/api/fuel/tanks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(201);
    const second = await fetch(`${base}/api/fuel/tanks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(second.status).toBe(409);
  });

  it('POST /api/lottery/games registers a game', async () => {
    const res = await fetch(`${base}/api/lottery/games`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gameNumber: 'MI-100',
        name: 'Cashword',
        ticketPriceCents: 500,
        ticketsPerPack: 60,
      }),
    });
    expect(res.status).toBe(201);
  });

  it('GET /api/lottery/packs shows remaining tickets and values', async () => {
    const res = await fetch(`${base}/api/lottery/packs?storeId=${STORE_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{
      tickets_remaining: number;
      sold_value_cents: number;
    }>;
    expect(body[0].tickets_remaining).toBe(50);
    expect(body[0].sold_value_cents).toBe(5000);
  });

  it('POST /api/ordering/suppliers adds a supplier', async () => {
    const res = await fetch(`${base}/api/ordering/suppliers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Core-Mark' }),
    });
    expect(res.status).toBe(201);
  });

  it('POST /api/daily-closes computes expected sales from POS and derives over/short', async () => {
    const res = await fetch(`${base}/api/daily-closes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId: STORE_ID,
        closeDate: '2026-12-01',
        countedCashCents: 15000,
        cardCents: 9850,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      expected_sales_cents: number;
      over_short_cents: number;
      transaction_count: number;
    };
    expect(body.expected_sales_cents).toBe(25000);
    expect(body.over_short_cents).toBe(-150);
    expect(body.transaction_count).toBe(12);
  });

  it('GET /api/billing/plans lists Core and Pro with their ranges', async () => {
    const res = await fetch(`${base}/api/billing/plans`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ plan: string }>;
    expect(body.map((p) => p.plan)).toEqual(['core', 'pro']);
  });

  it('POST /api/billing/subscribe records the plan and says no card was charged', async () => {
    const res = await fetch(`${base}/api/billing/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ storeId: STORE_ID, plan: 'pro', priceCents: 11900 }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { plan: string; payment: string };
    expect(body.plan).toBe('pro');
    expect(body.payment).toBe('not_collected');
  });
});
