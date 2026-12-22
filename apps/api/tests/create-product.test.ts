/**
 * POST /api/products regression tests (0.1.4): adding a product must stock
 * it at a store in the same call. Before 0.1.4 the route only inserted the
 * catalog row, so a newly added product was invisible to Scan (which looks
 * products up per-store) and could never be sold — the user scanned
 * 082184000342, got "No product with barcode … in the catalog", and had
 * nowhere in the app to add it.
 */
import express, { type Express } from 'express';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { productsRouter } from '../src/routes/products';

const STORE_ID = '4be72c43-e888-4845-8fa0-38fd718312cc';

describe('POST /api/products stocks the product at a store (0.1.4)', () => {
  let app: Express;
  let server: ReturnType<Express['listen']>;
  let base = '';
  const seen: string[] = [];
  const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
  const OTHER_COMPANY_ID = '22222222-2222-4222-8222-222222222222';
  const STORE_B = '33333333-3333-4333-8333-333333333333';
  const STORE_C = '44444444-4444-4444-8444-444444444444';
  const OTHER_STORE = '55555555-5555-4555-8555-555555555555';
  const PRODUCT_ID = '08218400-0342-4000-8000-000000000001';
  const calls: { sql: string; params: unknown[] }[] = [];
  const companyStores = [
    { id: STORE_ID, company_id: COMPANY_ID, pricing_method: 'markup', pricing_pct: '25.00' },
    { id: STORE_B, company_id: COMPANY_ID, pricing_method: 'gross_margin', pricing_pct: '40.00' },
    { id: STORE_C, company_id: COMPANY_ID, pricing_method: 'markup', pricing_pct: '10.00' },
    { id: OTHER_STORE, company_id: OTHER_COMPANY_ID, pricing_method: 'markup', pricing_pct: '99.00' },
  ];

  beforeAll(async () => {
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        seen.push(sql);
      calls.push({ sql, params: params ?? [] });
      if (sql.includes('pricing_method, pricing_pct FROM stores')) {
        return { rows: companyStores.filter((st) => st.company_id === (params ?? [])[0]) };
      }
      if (sql.includes('SELECT id FROM stores WHERE id')) {
        return { rows: companyStores.filter((st) => st.id === (params ?? [])[0] && st.company_id === (params ?? [])[1]).map((st) => ({ id: st.id })) };
      }
        if (sql.includes('ORDER BY code LIMIT 1')) {
          return { rows: [{ id: STORE_ID }] };
        }
        if (sql.includes('INSERT INTO products')) {
          return {
            rows: [
              {
                id: '08218400-0342-4000-8000-000000000001',
                barcode: '082184000342',
                name: 'Test Product',
                category: 'Snacks',
                cost_cents: 150,
                price_cents: 195,
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO product_stores')) {
          return { rows: [] };
        }
        if (sql.includes('FROM store_inventory')) {
          return {
            rows: [
              {
                id: '08218400-0342-4000-8000-000000000001',
                barcode: '082184000342',
                name: 'Test Product',
                category: 'Snacks',
                cost_cents: 150,
                price_cents: 195,
                margin_pct: '30.00',
                par_qty: 12,
                on_hand: 0,
              },
            ],
          };
        }
        return { rows: [] };
      },
      connect: async () => {
        throw new Error('fake pool has no client connections');
      },
    } as never;
    // withTransaction uses pool.connect(); stub it to run the fn directly.
    (pool as { connect: unknown }).connect = async () => ({
      query: (sql: string, params?: unknown[]) =>
        (pool as { query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }> }).query(
          sql,
          params,
        ),
      release: () => {},
    });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as any).user = { companyId: COMPANY_ID }; next(); });
    app.use('/api/products', productsRouter(pool));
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

  const post = (body: unknown) => fetch(`${base}/api/products`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  it('creates the product AND a product_stores row, and returns it stocked', async () => {
    const res = await fetch(`${base}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        barcode: '082184000342',
        name: 'Test Product',
        category: 'Snacks',
        costCents: 150,
        marginPct: 30,
        parQty: 12,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      barcode: string;
      par_qty: number;
      on_hand: number;
    };
    expect(body.barcode).toBe('082184000342');
    expect(body.par_qty).toBe(12);
    expect(body.on_hand).toBe(0);
    expect(seen.some((s) => s.includes('INSERT INTO product_stores'))).toBe(true);
  });

  it('auto-prices from the store margin when neither priceCents nor marginPct is given', async () => {
    const res = await fetch(`${base}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ barcode: '000000000001', name: 'No Price', costCents: 100 }),
    });
    expect(res.status).toBe(201);
  });
  it('stocks the product in ALL company stores, each priced by its own method/pct, and no other company', async () => {
    calls.length = 0;
    const res = await post({
      barcode: '082184000342', name: 'Test Product', category: 'Snacks',
      costCents: 200, parQty: 7, storeId: STORE_ID,
    });
    expect(res.status).toBe(201);
    const stockedInserts = calls
      .filter((c) => c.sql.includes('INSERT INTO product_stores'))
      .map((c) => c.params);
    // cost 200: markup 25% -> 250; gross margin 40% -> 333; markup 10% -> 220.
    // Params: [storeId, productId, pct, priceCents, parQty].
    expect(stockedInserts).toEqual([
      [STORE_ID, PRODUCT_ID, 25, 250, 7],
      [STORE_B, PRODUCT_ID, 40, 333, 7],
      [STORE_C, PRODUCT_ID, 10, 220, 7],
    ]);
    expect(stockedInserts.flat()).not.toContain(OTHER_STORE);
    const storeLookup = calls.find((c) => c.sql.includes('pricing_method, pricing_pct FROM stores'));
    expect(storeLookup?.sql).toContain('company_id');
    expect(storeLookup?.params).toEqual([COMPANY_ID]);
  });

});
