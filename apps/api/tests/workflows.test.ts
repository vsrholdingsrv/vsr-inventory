import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import { createApp } from '../src/index';
import { hashPassword } from '../src/auth';
import { testDatabase } from './database';
import type { Express } from 'express';
let database: Awaited<ReturnType<typeof testDatabase>>,
  server: ReturnType<Express['listen']>,
  base: string;
const ids = {
  owner: '10000000-0000-4000-8000-000000000001',
  employee: '10000000-0000-4000-8000-000000000002',
  s1: '20000000-0000-4000-8000-000000000001',
  s2: '20000000-0000-4000-8000-000000000002',
  p: '30000000-0000-4000-8000-000000000001',
};
const sendMail = vi.fn(async () => '<test-message@example.test>');
type Session = { cookie: string; csrf: string };
let owner: Session, employee: Session, po: string, vendor: string;
async function req(
  path: string,
  method = 'GET',
  body?: unknown,
  session?: Session,
  store = ids.s1,
  extra: Record<string, string> = {},
) {
  const r = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Store-ID': store,
      ...(session
        ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf }
        : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: r.status,
    data: await r.json(),
    cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '',
    cookieHeader: r.headers.get('set-cookie'),
  };
}
async function login(email: string) {
  const r = await req('/api/auth/login', 'POST', {
    email,
    password: 'Test password 123!',
  });
  expect(r.status).toBe(200);
  expect(r.cookieHeader).toContain('HttpOnly');
  return { cookie: r.cookie, csrf: r.data.csrfToken };
}
const csv = (id = 'sale-1', qty = 2, price = '1.99') =>
  `transaction_id,line_id,barcode,quantity,unit_price,timestamp\n${id},1,049000050103,${qty},${price},2026-12-12T12:00:00-05:00\n`;
beforeAll(async () => {
  database = await testDatabase();
  const q = database.pool.query.bind(database.pool),
    hash = await hashPassword('Test password 123!');
  await q(
    `INSERT INTO app_users(id,email,name,role,password_hash) VALUES($1,'owner@example.test','Owner','owner',$3),($2,'employee@example.test','Employee','employee',$3)`,
    [ids.owner, ids.employee, hash],
  );
  await q(
    `INSERT INTO stores(id,code,name) VALUES($1,'ONE','First Store'),($2,'TWO','Second Store')`,
    [ids.s1, ids.s2],
  );
  await q('INSERT INTO user_stores(user_id,store_id) VALUES($1,$2)', [
    ids.employee,
    ids.s1,
  ]);
  await q(
    `INSERT INTO products(id,barcode,name,cost_cents,price_cents) VALUES($1,'049000050103','Cola',100,199)`,
    [ids.p],
  );
  await q(
    'INSERT INTO product_stores(store_id,product_id,price_cents,par_qty) VALUES($1,$3,199,30),($2,$3,249,10)',
    [ids.s1, ids.s2, ids.p],
  );
  await q(
    `INSERT INTO movements(store_id,product_id,type,qty_delta,cost_cents) VALUES($1,$3,'receive',100,100),($2,$3,'receive',10,100)`,
    [ids.s1, ids.s2, ids.p],
  );
  server = createApp(database.pool, sendMail).listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  owner = await login('owner@example.test');
  employee = await login('employee@example.test');
}, 30000);
afterAll(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  await database?.db.close();
});
describe('authenticated workflows with PostgreSQL', () => {
  it('requires authentication and CSRF', async () => {
    expect((await req('/api/products')).status).toBe(401);
    expect(
      (
        await req(
          '/api/stores',
          'POST',
          { code: 'BAD', name: 'Bad' },
          owner,
          ids.s1,
          { 'X-CSRF-Token': 'wrong' },
        )
      ).status,
    ).toBe(403);
  });
  it('rejects wrong passwords and foreign login origins', async () => {
    expect(
      (
        await req('/api/auth/login', 'POST', {
          email: 'owner@example.test',
          password: 'wrong',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await req(
          '/api/auth/login',
          'POST',
          { email: 'owner@example.test', password: 'Test password 123!' },
          undefined,
          ids.s1,
          { Origin: 'https://evil.test' },
        )
      ).status,
    ).toBe(403);
  });
  it('restricts store lists, query/body selection and resource IDs', async () => {
    expect(
      (await req('/api/stores', 'GET', undefined, employee)).data.map(
        (s: { id: string }) => s.id,
      ),
    ).toEqual([ids.s1]);
    expect(
      (await req('/api/products', 'GET', undefined, employee, ids.s2)).status,
    ).toBe(403);
    expect(
      (
        await req(
          '/api/movements',
          'POST',
          { storeId: ids.s2, productId: ids.p, type: 'receive', qty: 1 },
          employee,
        )
      ).status,
    ).toBe(400);
    const r = await database.pool.query(
      'INSERT INTO invoice_scans(store_id) VALUES($1) RETURNING id',
      [ids.s2],
    );
    expect(
      (await req('/api/invoices/' + r.rows[0].id, 'GET', undefined, employee))
        .status,
    ).toBe(403);
  });
  it('blocks direct calls to owner endpoints by employees', async () => {
    for (const [path, method] of [
      ['/api/reports', 'GET'],
      ['/api/ordering/suppliers', 'POST'],
      ['/api/sales/import/confirm', 'POST'],
      ['/api/products', 'POST'],
      ['/api/auth/users', 'GET'],
    ])
      expect(
        (await req(path, method, method === 'POST' ? {} : undefined, employee))
          .status,
      ).toBe(403);
  });
  it('returns stock from the selected store only', async () => {
    expect(
      (await req('/api/products/' + ids.p, 'GET', undefined, owner)).data
        .on_hand,
    ).toBe(100);
    expect(
      (await req('/api/products/' + ids.p, 'GET', undefined, owner, ids.s2))
        .data.on_hand,
    ).toBe(10);
  });
  it('creates an assigned employee and revokes sessions on disable', async () => {
    const body = {
      name: 'New user',
      email: 'new@example.test',
      password: 'Test password 123!',
      role: 'employee',
      storeIds: [ids.s2],
    };
    const r = await req('/api/auth/users', 'POST', body, owner);
    expect(r.status).toBe(201);
    const session = await login(body.email);
    expect((await req('/api/products', 'GET', undefined, session)).status).toBe(
      403,
    );
    expect(
      (await req('/api/products', 'GET', undefined, session, ids.s2)).status,
    ).toBe(200);
    expect(
      (
        await req(
          '/api/auth/users/' + r.data.id,
          'PATCH',
          { ...body, active: false },
          owner,
        )
      ).status,
    ).toBe(200);
    expect(
      (await req('/api/products', 'GET', undefined, session, ids.s2)).status,
    ).toBe(401);
  });
  it('creates and edits vendor contacts', async () => {
    const r = await req(
      '/api/ordering/suppliers',
      'POST',
      { name: 'Vendor', email: 'vendor@example.test' },
      owner,
    );
    expect(r.status).toBe(201);
    vendor = r.data.id;
    expect(
      (
        await req(
          '/api/ordering/suppliers/' + vendor,
          'PATCH',
          {
            name: 'Updated Vendor',
            email: 'vendor@example.test',
            phone: '555-0100',
            active: true,
          },
          owner,
        )
      ).status,
    ).toBe(200);
  });
  it('creates a store and stocks existing products with independent settings', async () => {
    const r = await req(
      '/api/stores',
      'POST',
      { code: 'THREE', name: 'Third Store' },
      owner,
    );
    expect(r.status).toBe(201);
    const body = {
      storeId: r.data.id,
      name: 'Cola',
      barcode: '049000050103',
      costCents: 100,
      priceCents: 299,
      parQty: 20,
      reorderPoint: 5,
      location: 'Cooler',
      supplierId: vendor,
    };
    expect(
      (await req('/api/products/' + ids.p, 'PATCH', body, owner, r.data.id))
        .status,
    ).toBe(200);
    expect(
      (await req('/api/products', 'GET', undefined, owner, r.data.id)).data[0],
    ).toMatchObject({
      price_cents: 299,
      reorder_point: 5,
      location: 'Cooler',
      supplier_id: vendor,
    });
    expect(
      (await req('/api/products', 'GET', undefined, owner)).data[0].price_cents,
    ).toBe(199);
  });
  it('emails reviewed order content once through the adapter', async () => {
    const r = await req(
      '/api/ordering/purchase-orders',
      'POST',
      {
        storeId: ids.s1,
        supplierId: vendor,
        lines: [{ productId: ids.p, qty: 4, unitCostCents: 100 }],
      },
      owner,
    );
    expect(r.status).toBe(201);
    po = r.data.id;
    const exported = await req(
      `/api/ordering/purchase-orders/${po}/export`,
      'GET',
      undefined,
      owner,
    );
    expect(exported.data.content).toContain('4 x Cola');
    expect(
      (await req(`/api/ordering/purchase-orders/${po}/send`, 'POST', {}, owner))
        .status,
    ).toBe(200);
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'vendor@example.test',
        text: exported.data.content,
      }),
    );
    expect(
      (await req(`/api/ordering/purchase-orders/${po}/send`, 'POST', {}, owner))
        .status,
    ).toBe(409);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });
  it('receives orders only once and keeps movements append-only', async () => {
    expect(
      (
        await req(
          `/api/ordering/purchase-orders/${po}/receive`,
          'POST',
          {},
          owner,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await req(
          `/api/ordering/purchase-orders/${po}/receive`,
          'POST',
          {},
          owner,
        )
      ).status,
    ).toBe(400);
    expect(
      (await req('/api/products/' + ids.p, 'GET', undefined, owner)).data
        .on_hand,
    ).toBe(104);
    await expect(database.pool.query('DELETE FROM movements')).rejects.toThrow(
      'append-only',
    );
  });
  it('keeps uncertain email attempts in review, never sent', async () => {
    const r = await req(
      '/api/ordering/purchase-orders',
      'POST',
      {
        storeId: ids.s1,
        supplierId: vendor,
        lines: [{ productId: ids.p, qty: 1, unitCostCents: 100 }],
      },
      owner,
    );
    sendMail.mockRejectedValueOnce(new Error('mail timeout'));
    expect(
      (
        await req(
          `/api/ordering/purchase-orders/${r.data.id}/send`,
          'POST',
          {},
          owner,
        )
      ).status,
    ).toBe(502);
    expect(
      (
        await req(
          `/api/ordering/purchase-orders/${r.data.id}`,
          'GET',
          undefined,
          owner,
        )
      ).data,
    ).toMatchObject({ status: 'draft', delivery_status: 'review' });
    expect(
      (
        await req(
          `/api/ordering/purchase-orders/${r.data.id}/send`,
          'POST',
          {},
          owner,
        )
      ).status,
    ).toBe(409);
  });
  it('previews without posting, confirms imports and skips duplicate files', async () => {
    const body = { storeId: ids.s1, csv: csv() };
    expect(
      (await req('/api/sales/import/preview', 'POST', body, owner)).data,
    ).toMatchObject({ ready: 1, errors: 0 });
    expect(
      (await req('/api/products/' + ids.p, 'GET', undefined, owner)).data
        .on_hand,
    ).toBe(104);
    expect(
      (
        await req(
          '/api/sales/import/confirm',
          'POST',
          { ...body, confirmed: true },
          owner,
        )
      ).data.imported,
    ).toBe(1);
    expect(
      (
        await req(
          '/api/sales/import/confirm',
          'POST',
          { ...body, confirmed: true },
          owner,
        )
      ).data,
    ).toMatchObject({ imported: 0, duplicates: 1 });
    expect(
      (await req('/api/products/' + ids.p, 'GET', undefined, owner)).data
        .on_hand,
    ).toBe(102);
  });
  it('rejects changed IDs and oversells without partial writes', async () => {
    expect(
      (
        await req(
          '/api/sales/import/preview',
          'POST',
          { storeId: ids.s1, csv: csv('sale-1', 3) },
          owner,
        )
      ).data.errors,
    ).toBe(1);
    expect(
      (
        await req(
          '/api/sales/import/confirm',
          'POST',
          { storeId: ids.s1, csv: csv('too-many', 9999), confirmed: true },
          owner,
        )
      ).status,
    ).toBe(409);
    expect(
      (await req('/api/products/' + ids.p, 'GET', undefined, owner)).data
        .on_hand,
    ).toBe(102);
  });
  it('separates imported revenue from idempotent simulated checkout', async () => {
    const body = {
      storeId: ids.s1,
      transactionId: '90000000-0000-4000-8000-000000000001',
      lines: [{ productId: ids.p, qty: 1 }],
    };
    expect(
      (await req('/api/sales/simulate', 'POST', body, owner)).data.totalCents,
    ).toBe(199);
    expect(
      (await req('/api/sales/simulate', 'POST', body, owner)).data.duplicate,
    ).toBe(true);
    const r = await req(
      '/api/reports?from=2026-12-12&to=2026-12-12&source=csv',
      'GET',
      undefined,
      owner,
    );
    expect(r.status).toBe(200);
    expect(r.data.totals).toMatchObject({
      units: 2,
      revenue_cents: 398,
      cogs_cents: 200,
      gross_profit_cents: 198,
    });
  });
  it('records losses with cost snapshots and blocks negative stock', async () => {
    expect(
      (
        await req(
          '/api/movements',
          'POST',
          {
            storeId: ids.s1,
            productId: ids.p,
            type: 'shrinkage',
            qty: 3,
            note: 'Test loss',
          },
          employee,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await database.pool.query(
          "SELECT cost_cents FROM movements WHERE type='shrinkage'",
        )
      ).rows[0].cost_cents,
    ).toBe(100);
    expect(
      (
        await req(
          '/api/movements',
          'POST',
          { storeId: ids.s1, productId: ids.p, type: 'shrinkage', qty: 9999 },
          employee,
        )
      ).status,
    ).toBe(409);
  });
  it('counts against server stock rather than client-supplied expectations', async () => {
    const r = await req(
      '/api/movements/cycle-counts',
      'POST',
      { storeId: ids.s1, productId: ids.p, countedQty: 90, expectedQty: 0 },
      employee,
    );
    expect(r.status).toBe(201);
    expect(r.data.onHand).toBe(90);
    expect(r.data.cycleCount.expected_qty).toBe(98);
  });

  it('matches invoice drafts explicitly and receives confirmed lines only once', async () => {
    const r = await req(
      '/api/invoices/manual',
      'POST',
      {
        storeId: ids.s1,
        supplier: 'Vendor',
        invoiceNumber: 'TEST-INVOICE',
        lines: [
          {
            name: 'Unknown OCR item',
            barcode: '000000000000',
            qty: 2,
            unitCostCents: 123,
          },
        ],
      },
      employee,
    );
    expect(r.status).toBe(201);
    const id = r.data.id,
      lineId = r.data.lines[0].id;
    expect(
      (
        await req(
          '/api/invoices/' + id + '/lines/' + lineId,
          'PATCH',
          { productId: ids.p, qty: 5, unitCostCents: 123 },
          employee,
        )
      ).status,
    ).toBe(200);
    const confirmed = await req(
      '/api/invoices/' + id + '/confirm',
      'POST',
      { lineIds: [lineId] },
      employee,
    );
    expect(confirmed.status).toBe(200);
    expect(confirmed.data.movementsPosted).toBe(1);
    expect(
      (
        await req(
          '/api/invoices/' + id + '/confirm',
          'POST',
          { lineIds: [lineId] },
          employee,
        )
      ).status,
    ).toBe(400);
    expect(
      (await req('/api/products/' + ids.p, 'GET', undefined, employee)).data
        .on_hand,
    ).toBe(95);
  });
  it('prevents editing your own owner role and logs out sessions', async () => {
    expect(
      (
        await req(
          '/api/auth/users/' + ids.owner,
          'PATCH',
          {
            name: 'Owner',
            email: 'owner@example.test',
            role: 'employee',
            storeIds: [],
            active: false,
          },
          owner,
        )
      ).status,
    ).toBe(400);
    const session = await login('employee@example.test');
    expect((await req('/api/auth/logout', 'POST', {}, session)).status).toBe(
      200,
    );
    expect((await req('/api/auth/me', 'GET', undefined, session)).status).toBe(
      401,
    );
  });
  it('preserves manager scope, summary CSV imports, and owner audit access', async () => {
    expect(
      (
        await req(
          '/api/auth/users',
          'POST',
          {
            name: 'Manager',
            email: 'manager@example.test',
            password: 'Test password 123!',
            role: 'manager',
            storeIds: [ids.s1],
          },
          owner,
        )
      ).status,
    ).toBe(201);
    const manager = await login('manager@example.test');
    expect(
      (await req('/api/stores', 'GET', undefined, manager)).data.map(
        (s: { id: string }) => s.id,
      ),
    ).toEqual([ids.s1]);
    expect(
      (await req('/api/products', 'GET', undefined, manager, ids.s2)).status,
    ).toBe(403);
    expect(
      (await req('/api/auth/users', 'GET', undefined, manager)).status,
    ).toBe(403);
    expect(
      (await req('/api/stores', 'POST', { code: 'NO', name: 'No' }, manager))
        .status,
    ).toBe(403);
    const payload = {
      storeId: ids.s1,
      filename: 'daily-summary.csv',
      csvText: 'UPC,Qty,Unit Price\n049000050103,1,1.99\n',
    };
    expect(
      (await req('/api/imports/sales/preview', 'POST', payload, manager))
        .status,
    ).toBe(200);
    const imported = await req('/api/imports/sales', 'POST', payload, manager);
    expect(imported.status).toBe(201);
    expect(imported.data.summary.totalCents).toBe(199);
    expect(
      (await req('/api/imports/sales', 'POST', payload, manager)).status,
    ).toBe(409);
    const day = new Date().toISOString().slice(0, 10);
    const report = await req(
      `/api/reports?from=${day}&to=${day}&source=csv-summary`,
      'GET',
      undefined,
      manager,
    );
    expect(report.status).toBe(200);
    expect(report.data.totals.revenue_cents).toBe(199);
    expect(
      (await req('/api/auth/audit', 'GET', undefined, manager)).status,
    ).toBe(403);
    expect(
      (await req('/api/auth/audit', 'GET', undefined, owner)).data.length,
    ).toBeGreaterThan(0);
  });
  it('rate limits repeated login failures', async () => {
    for (let i = 0; i < 21; i++)
      await req('/api/auth/login', 'POST', {
        email: 'missing@example.test',
        password: 'x',
      });
    expect(
      (
        await req('/api/auth/login', 'POST', {
          email: 'missing@example.test',
          password: 'x',
        })
      ).status,
    ).toBe(429);
  });
});
