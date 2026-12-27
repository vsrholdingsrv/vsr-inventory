/**
 * e2e-journey.test.ts — the whole money journey through the real
 * routers and middleware (v0.7.0): owner setup → invite employee →
 * accept → employee blocked from money screens → CSV sales import →
 * duplicate refused → profit report reflects the import → audit
 * trail shows every step. One stateful fake pool stands in for
 * Postgres; every route, gate and calculation is the production code.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { type Express } from 'express';
import type { Pool } from 'pg';
import { requireAuth, scopeEmployeeToStore } from '../src/auth';
import { authRouter } from '../src/routes/auth';
import { importsRouter } from '../src/routes/imports';
import { reportsRouter } from '../src/routes/reports';

const STORE = '4be72c43-e888-4845-8fa0-38fd718312cc';
const PRODUCTS = [
  { id: 'p-coke', name: 'Coca-Cola 20oz', barcode: '049000050103', cost_cents: 110, price_cents: 121 },
  { id: 'p-rb', name: 'Red Bull 8.4oz', barcode: '611269991000', cost_cents: 185, price_cents: 204 },
  { id: 'p-snickers', name: 'Snickers Bar', barcode: '040000001017', cost_cents: 95, price_cents: 105 },
];
const INITIAL_STOCK: Record<string, number> = {
  'p-coke': 67,
  'p-rb': 48,
  'p-snickers': 40,
};

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

interface FakeUser {
  id: string; email: string; name: string; password_hash: string;
  role: string; store_id: string | null; company_id: string;
  is_platform_admin: boolean; active: boolean;
  created_at: string; last_login_at: string | null;
}

function journeyDb() {
  const users: FakeUser[] = [];
  const sessions = new Map<string, { user_id: string; expires_at: Date }>();
  const authTokens: { id: string; user_id: string; purpose: string; token_hash: string; expires_at: Date; used_at: Date | null }[] = [];
  const movements: { product_id: string; type: string; qty_delta: number; cost_cents: number | null }[] = [];
  const posTransactions: { total_cents: number }[] = [];
  const importHashes = new Set<string>();
  const audit: { action: string }[] = [];
  let seq = 0;

  const onHand = (productId: string) =>
    (INITIAL_STOCK[productId] ?? 0) +
    movements.filter((m) => m.product_id === productId).reduce((s, m) => s + m.qty_delta, 0);

  const query = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };

    /* auth */
    if (s.includes('COUNT(*) AS n FROM users')) return { rows: [{ n: String(users.length) }] };
    if (s.includes('FROM companies')) return { rows: [{ id: COMPANY }] };
    if (s.includes('INSERT INTO users')) {
      const isSetup = s.includes('is_platform_admin)');
      if (users.some((u) => u.email === params[0])) {
        const err = new Error('duplicate') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      const user: FakeUser = {
        id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
        email: params[0] as string,
        name: params[1] as string,
        password_hash: params[2] as string,
        role: isSetup ? 'owner' : (params[3] as string),
        store_id: isSetup ? null : ((params[4] as string | null) ?? null),
        company_id: (isSetup ? params[3] : params[5]) as string,
        is_platform_admin: isSetup,
        active: !s.includes('FALSE'),
        created_at: new Date().toISOString(),
        last_login_at: null,
      };
      users.push(user);
      return { rows: [user] };
    }
    if (s.includes('INSERT INTO sessions')) {
      sessions.set(params[1] as string, { user_id: params[0] as string, expires_at: params[2] as Date });
      return { rows: [] };
    }
    if (s.includes('FROM sessions s')) {
      const session = sessions.get(params[0] as string);
      const user = session && users.find((u) => u.id === session.user_id);
      if (!session || !user || !user.active || session.expires_at <= new Date()) return { rows: [] };
      return { rows: [{ id: user.id, email: user.email, name: user.name, role: user.role, store_id: user.store_id, company_id: user.company_id, is_platform_admin: user.is_platform_admin }] };
    }
    if (s.includes('FROM users WHERE email = $1')) return { rows: users.filter((u) => u.email === params[0]) };
    if (s.includes('UPDATE users SET last_login_at')) return { rows: [] };
    if (s.includes('active = TRUE')) {
      const user = users.find((u) => u.id === params[0]);
      if (!user) return { rows: [] };
      user.password_hash = params[1] as string;
      user.active = true;
      return { rows: [user] };
    }
    if (s.includes('UPDATE auth_tokens SET used_at = now() WHERE user_id')) {
      for (const t of authTokens) if (t.user_id === params[0] && t.purpose === params[1] && !t.used_at) t.used_at = new Date();
      return { rows: [] };
    }
    if (s.includes('INSERT INTO auth_tokens')) {
      authTokens.push({ id: `tok-${authTokens.length + 1}`, user_id: params[0] as string, purpose: params[1] as string, token_hash: params[2] as string, expires_at: params[3] as Date, used_at: null });
      return { rows: [] };
    }
    if (s.includes('FROM auth_tokens t')) {
      const t = authTokens.find((x) => x.token_hash === params[0] && x.purpose === params[1]);
      const user = t && users.find((u) => u.id === t.user_id);
      if (!t || !user) return { rows: [] };
      return { rows: [{ id: t.id, user_id: t.user_id, expires_at: t.expires_at, used_at: t.used_at, email: user.email, name: user.name, role: user.role, store_id: user.store_id, active: user.active }] };
    }
    if (s.includes('UPDATE auth_tokens SET used_at = now() WHERE id')) {
      const t = authTokens.find((x) => x.id === params[0]);
      if (t) t.used_at = new Date();
      return { rows: [] };
    }
    if (s.includes('INSERT INTO audit_log')) {
      audit.push({ action: params[2] as string });
      return { rows: [] };
    }
    if (s.includes('FROM audit_log')) {
      return { rows: [...audit].reverse().map((a, i) => ({ id: `a-${i}`, user_email: null, action: a.action, detail: null, created_at: new Date().toISOString(), store_name: null })) };
    }

    /* stores / catalog / stock */
    if (s.includes('SELECT id FROM stores WHERE id = $1::uuid')) {
      const inCompany = params.length < 2 || params[1] === COMPANY;
      return { rows: inCompany && params[0] === STORE ? [{ id: STORE }] : [] };
    }
    if (s.includes('SELECT id FROM stores WHERE code = $1')) {
      return { rows: params[0] === 'STORE-001' ? [{ id: STORE }] : [] };
    }
    if (s.includes('FROM products') && !s.includes('JOIN')) return { rows: PRODUCTS };
    if (s.includes('FROM product_stores')) return { rows: [] };
    if (s.includes('FROM store_inventory') && s.includes('product_id, on_hand')) {
      return { rows: PRODUCTS.map((p) => ({ product_id: p.id, on_hand: onHand(p.id) })) };
    }

    /* imports */
    if (s.includes('import-overlap-check')) return { rows: [] }; if (s.includes('FROM sales_imports') && s.includes('file_hash')) {
      return { rows: importHashes.has(params[1] as string) ? [{ id: 'imp-1', filename: 'sales.csv', created_at: new Date().toISOString() }] : [] };
    }
    if (s.includes('INSERT INTO sales_imports')) {
      if (importHashes.has(params[2] as string)) {
        const err = new Error('duplicate') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      importHashes.add(params[2] as string);
      return { rows: [{ id: 'imp-1' }] };
    }
    if (s.includes('INSERT INTO pos_transactions')) {
      posTransactions.push({ total_cents: params[2] as number });
      return { rows: [] };
    }
    if (s.includes('INSERT INTO movements')) {
      movements.push({ product_id: params[1] as string, type: 'sale', qty_delta: params[2] as number, cost_cents: params[3] as number });
      return { rows: [] };
    }
    if (s.includes('INSERT INTO sales_import_lines') || s.includes('INSERT INTO pos_events')) return { rows: [] };

    /* reports, computed from what the journey actually posted */
    if (s.includes('FROM pos_transactions') && !s.includes('FROM movements')) {
      return { rows: [{ revenue_cents: posTransactions.reduce((sum, t) => sum + t.total_cents, 0), transactions: posTransactions.length }] };
    }
    if (s.includes("m.type = 'sale'") && s.includes('units_sold') && !s.includes('GROUP BY')) {
      const sales = movements.filter((m) => m.type === 'sale');
      return { rows: [{ units_sold: sales.reduce((sum, m) => sum - m.qty_delta, 0), cogs_cents: sales.reduce((sum, m) => sum - m.qty_delta * (m.cost_cents ?? 0), 0) }] };
    }
    if (s.includes("m.type IN ('shrinkage'")) return { rows: [] };
    if (s.includes("m.type = 'return'")) return { rows: [{ units: 0 }] };
    if (s.includes('GROUP BY p.id')) {
      return {
        rows: PRODUCTS.map((p) => {
          const sold = movements.filter((m) => m.product_id === p.id && m.type === 'sale');
          const units = sold.reduce((sum, m) => sum - m.qty_delta, 0);
          return {
            product_id: p.id, name: p.name, barcode: p.barcode,
            units_sold: units,
            cogs_cents: units * p.cost_cents,
            revenue_est_cents: units * p.price_cents,
          };
        }).filter((r) => r.units_sold > 0),
      };
    }
    if (s.includes('FROM store_inventory')) {
      return {
        rows: [{
          value_cents: PRODUCTS.reduce((sum, p) => sum + onHand(p.id) * p.cost_cents, 0),
          units: PRODUCTS.reduce((sum, p) => sum + onHand(p.id), 0),
        }],
      };
    }
    throw new Error(`journey fake: unhandled SQL: ${s}`);
  };

  const pool = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as Pool;
  return { pool, audit, movements, onHand };
}

const SAMPLE_CSV = [
  'UPC,Description,Qty Sold,Price,Total',
  '049000050103,Coca-Cola 20oz,3,1.21,3.63',
  '611269991000,Red Bull 8.4oz,2,2.04,4.08',
  '040000001017,Snickers Bar,2,1.05,2.10',
].join('\n');

describe('end-to-end journey', () => {
  let server: ReturnType<Express['listen']>;
  let base: string;
  let ownerToken = '';
  let employeeToken = '';
  const db = journeyDb();

  const call = async (path: string, init: { method?: string; token?: string; body?: unknown } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    const auth = requireAuth(db.pool);
    const storeScope = scopeEmployeeToStore(db.pool);
    app.use('/api/auth', authRouter(db.pool));
    app.use('/api/reports', auth, storeScope, reportsRouter(db.pool));
    app.use('/api/imports', auth, storeScope, importsRouter(db.pool));
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(() => server.close());

  it('owner sets up, invites an employee, employee accepts', async () => {
    const setup = await call('/api/auth/setup', {
      method: 'POST',
      body: { name: 'Owner', email: 'owner@journey.example', password: 'owner-pass-1' },
    });
    expect(setup.status).toBe(201);
    ownerToken = setup.json.token;

    const invite = await call('/api/auth/users/invite', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'Cashier', email: 'cashier@journey.example', role: 'employee', storeId: STORE },
    });
    expect(invite.status).toBe(201);
    const inviteToken = (invite.json.inviteLink as string).split('?invite=')[1];

    const accept = await call('/api/auth/accept-invite', {
      method: 'POST',
      body: { token: inviteToken, password: 'cashier-pass-1' },
    });
    expect(accept.status).toBe(200);
    employeeToken = accept.json.token;
  });

  it('employee is blocked from reports and imports', async () => {
    expect((await call(`/api/reports/profit?storeId=${STORE}`, { token: employeeToken })).status).toBe(403);
    const preview = await call('/api/imports/sales/preview', {
      method: 'POST',
      token: employeeToken,
      body: { storeId: STORE, filename: 'sales.csv', csvText: SAMPLE_CSV },
    });
    expect(preview.status).toBe(403);
  });

  it('owner imports the sample sales file; stock drops, duplicate refused', async () => {
    const preview = await call('/api/imports/sales/preview', {
      method: 'POST',
      token: ownerToken,
      body: { storeId: STORE, filename: 'sales.csv', csvText: SAMPLE_CSV },
    });
    expect(preview.status).toBe(200);
    expect(preview.json.summary).toMatchObject({ postedCount: 3, totalUnits: 7, totalCents: 981 });

    const confirm = await call('/api/imports/sales', {
      method: 'POST',
      token: ownerToken,
      body: { storeId: STORE, filename: 'sales.csv', csvText: SAMPLE_CSV },
    });
    expect(confirm.status).toBe(201);
    expect(db.onHand('p-coke')).toBe(64);
    expect(db.onHand('p-rb')).toBe(46);
    expect(db.onHand('p-snickers')).toBe(38);

    const duplicate = await call('/api/imports/sales', {
      method: 'POST',
      token: ownerToken,
      body: { storeId: STORE, filename: 'sales.csv', csvText: SAMPLE_CSV },
    });
    expect(duplicate.status).toBe(409);
    expect(db.movements).toHaveLength(3); // nothing double-posted
  });

  it('profit report reflects the import exactly', async () => {
    const report = await call(`/api/reports/profit?storeId=${STORE}`, { token: ownerToken });
    expect(report.status).toBe(200);
    // Revenue $9.81; COGS 3×$1.10 + 2×$1.85 + 2×$0.95 = $8.90.
    expect(report.json).toMatchObject({
      revenueCents: 981,
      transactions: 1,
      unitsSold: 7,
      cogsCents: 890,
      grossProfitCents: 91,
    });
    expect(report.json.byProduct).toHaveLength(3);
  });

  it('audit trail shows the whole journey', async () => {
    const audit = await call('/api/auth/audit', { token: ownerToken });
    expect(audit.status).toBe(200);
    const actions = (audit.json as { action: string }[]).map((a) => a.action);
    expect(actions).toContain('auth.setup');
    expect(actions).toContain('user.invited');
    expect(actions).toContain('user.invite_accepted');
    expect(actions).toContain('sales_import.confirmed');
  });
});
