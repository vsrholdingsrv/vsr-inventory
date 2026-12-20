/**
 * reports.test.ts — profit & shrinkage report (v0.4.0).
 *
 * The SQL aggregates run against a fake pool returning canned rows;
 * what is tested here is the gating (employee refused, manager pinned
 * to their store), date validation, and the derived math (gross
 * profit, margin, loss totals, turnover).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { type Express } from 'express';
import type { Pool } from 'pg';
import { requireAuth, scopeEmployeeToStore } from '../src/auth';
import { reportsRouter } from '../src/routes/reports';

const STORE_A = '4be72c43-e888-4845-8fa0-38fd718312cc';
const STORE_B = '43fa7f4e-51c2-4a7b-88fe-ca7f1a4af480';

const seenStoreParams: unknown[] = [];
const seenSql: string[] = [];

function fakePool(): Pool {
  const query = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' '); seenSql.push(s);
    if (s.includes('FROM sessions s')) {
      const token = params[0] as string;
      // Token hashes are opaque here; the test maps by insertion order
      // via the email embedded in the fake session rows below.
      const user = FAKE_SESSIONS.get(token);
      return { rows: user ? [user] : [] };
    }
    if (s.includes('SELECT id FROM stores WHERE id = $1::uuid')) {
      return {
        rows: [STORE_A, STORE_B].includes(params[0] as string)
          ? [{ id: params[0] }]
          : [],
      };
    }
    if (s.includes('FROM pos_transactions') && !s.includes('FROM movements')) {
      seenStoreParams.push(params[2] ?? null);
      return { rows: [{ revenue_cents: 10000, transactions: 40 }] };
    }
    if (s.includes("m.type = 'sale'") && s.includes('units_sold') && !s.includes('GROUP BY')) {
      return { rows: [{ units_sold: 55, cogs_cents: 6200 }] };
    }
    if (s.includes("'shrinkage', 'waste', 'damage', 'expired'")) {
      return {
        rows: [
          { type: 'shrinkage', units: 3, value_cents: 330 },
          { type: 'waste', units: 2, value_cents: 180 },
        ],
      };
    }
    if (s.includes("m.type = 'return'")) {
      return { rows: [{ units: 1 }] };
    }
    if (s.includes('GROUP BY p.id')) {
      return {
        rows: [
          {
            product_id: 'p-coke',
            name: 'Coca-Cola 20oz',
            barcode: '049000050103',
            units_sold: 30,
            cogs_cents: 3300,
            revenue_est_cents: 3630,
          },
        ],
      };
    }
    if (s.includes('FROM store_inventory')) {
      return { rows: [{ value_cents: 31000, units: 300 }] };
    }
    throw new Error(`fake pool: unhandled SQL: ${s}`);
  };
  return { query } as unknown as Pool;
}

// requireAuth hashes the bearer token before lookup; precompute the
// hashes for the three test tokens the same way auth.ts does.
import { hashToken } from '../src/auth';
const FAKE_SESSIONS = new Map<string, Record<string, unknown>>([
  [
    hashToken('owner-token'),
    { id: 'u-owner', email: 'owner@example.com', name: 'Owner', role: 'owner', store_id: null },
  ],
  [
    hashToken('mgr-token'),
    { id: 'u-mgr', email: 'mgr@example.com', name: 'Mgr', role: 'manager', store_id: STORE_A },
  ],
  [
    hashToken('emp-token'),
    { id: 'u-emp', email: 'emp@example.com', name: 'Emp', role: 'employee', store_id: STORE_A },
  ],
]);

describe('profit report', () => {
  let server: ReturnType<Express['listen']>;
  let base: string;

  const call = async (path: string, token?: string) => {
    const res = await fetch(`${base}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    const pool = fakePool();
    const app = express();
    app.use(express.json());
    app.use('/api/reports', requireAuth(pool), scopeEmployeeToStore(pool), reportsRouter(pool));
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(() => server.close());

  it('refuses employees and anonymous callers', async () => {
    expect((await call('/api/reports/profit', 'emp-token')).status).toBe(403);
    expect((await call('/api/reports/profit')).status).toBe(401);
  });

  it('owner gets derived profit, margin, losses and turnover', async () => {
    const { status, json } = await call(
      '/api/reports/profit?from=2026-12-01&to=2026-12-12',
      'owner-token',
    );
    expect(status).toBe(200);
    expect(json.revenueCents).toBe(10000);
    expect(json.cogsCents).toBe(6200);
    expect(json.grossProfitCents).toBe(3800);
    expect(json.grossMarginPct).toBe(38);
    expect(json.lossUnits).toBe(5);
    expect(json.lossValueCents).toBe(510);
    expect(json.turnover).toBe(0.2);
    const byProduct = json.byProduct as { profitEstCents: number }[];
    expect(byProduct[0].profitEstCents).toBe(330);
  });

  it('manager is pinned to their own store even when naming another', async () => {
    seenStoreParams.length = 0;
    const { status, json } = await call(
      `/api/reports/profit?storeId=${STORE_A}`,
      'mgr-token',
    );
    expect(status).toBe(200);
    expect(json.storeId).toBe(STORE_A);
    expect(seenStoreParams).toContain(STORE_A);
    // Naming another store is refused by the store-scope middleware.
    const other = await call(`/api/reports/profit?storeId=${STORE_B}`, 'mgr-token');
    expect(other.status).toBe(403);
  });

  it('excludes simulated Commander transactions by default, includes on request', async () => {
    seenSql.length = 0;
    const def = await call('/api/reports/profit', 'owner-token');
    expect(def.status).toBe(200);
    expect(def.json.includeSimulated).toBe(false);
    expect(seenSql.some((q) => q.includes("source <> 'commander-simulated'"))).toBe(true);
    expect(seenSql.some((q) => q.includes('Simulated checkout'))).toBe(true);
    seenSql.length = 0;
    const inc = await call('/api/reports/profit?includeSimulated=true', 'owner-token');
    expect(inc.status).toBe(200);
    expect(inc.json.includeSimulated).toBe(true);
    expect(seenSql.some((q) => q.includes('commander-simulated'))).toBe(false);
  });

  it('validates dates', async () => {
    expect(
      (await call('/api/reports/profit?from=12-01-2026', 'owner-token')).status,
    ).toBe(400);
    expect(
      (await call('/api/reports/profit?from=2026-12-12&to=2026-12-01', 'owner-token')).status,
    ).toBe(400);
  });
});
