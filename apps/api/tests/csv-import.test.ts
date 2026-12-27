/**
 * csv-import.test.ts — CSV sales imports (v0.5.0).
 *
 * Parser unit tests plus the full preview/confirm flow against a fake
 * pool: classification (posted / unmatched / over on-hand / invalid),
 * duplicate-file refusal, movement posting, and the employee gate.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { type Express } from 'express';
import type { Pool } from 'pg';
import { parseSalesCsv, splitCsv } from '../src/csvImport';
import { hashToken, requireAuth, scopeEmployeeToStore } from '../src/auth';
import { importsRouter } from '../src/routes/imports';

const STORE_A = '4be72c43-e888-4845-8fa0-38fd718312cc';
const COKE = '049000050103';
const SNICKERS = '040000001017';

describe('splitCsv', () => {
  it('handles quotes, embedded commas and CRLF', () => {
    const rows = splitCsv('a,b\r\n"hello, world","say ""hi"""\r\n1,2\n');
    expect(rows).toEqual([
      ['a', 'b'],
      ['hello, world', 'say "hi"'],
      ['1', '2'],
    ]);
  });
});

describe('parseSalesCsv', () => {
  it('detects common POS headers and parses money/qty', () => {
    const parsed = parseSalesCsv(
      `UPC,Item Description,Qty Sold,Unit Price,Extended Price\n${COKE},"Coca-Cola, 20oz",12,$1.21,$14.52\n`,
    );
    expect(parsed.fatal).toBeNull();
    expect(parsed.mapping.barcode).toBe('UPC');
    expect(parsed.mapping.qty).toBe('Qty Sold');
    expect(parsed.rows[0]).toMatchObject({
      barcode: COKE,
      qty: 12,
      unitPriceCents: 121,
      lineTotalCents: 1452,
      error: null,
    });
  });

  it('derives line total from unit price when no total column', () => {
    const parsed = parseSalesCsv(`barcode,quantity,price\n${COKE},3,1.50\n`);
    expect(parsed.rows[0].lineTotalCents).toBe(450);
  });

  it('flags bad rows instead of dropping them', () => {
    const parsed = parseSalesCsv(
      `upc,qty\n${COKE},5\nnot-a-upc,2\n${SNICKERS},0\n${SNICKERS},abc\n`,
    );
    expect(parsed.rows.map((r) => r.error)).toEqual([
      null,
      expect.stringContaining('does not look like a UPC'),
      expect.stringContaining('more than zero'),
      expect.stringContaining('not a number'),
    ]);
  });

  it('is fatal without barcode or qty columns, and honors overrides', () => {
    const csv = `Item Code X,Units Moved\n${COKE},4\n`;
    expect(parseSalesCsv(csv).fatal).toContain('barcode/UPC column');
    const fixed = parseSalesCsv(csv, {
      barcode: 'Item Code X',
      qty: 'Units Moved',
    });
    expect(fixed.fatal).toBeNull();
    expect(fixed.rows[0].qty).toBe(4);
  });
});

/* ------------------------------------------------------------ route flow */

const movements: unknown[][] = [];
const importHashes = new Set<string>(); const postedLines: any[] = []; const importMeta = new Map<string, any>();

function fakePool(): Pool {
  const query = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };
    if (s.includes('FROM sessions s')) {
      const user = SESSIONS.get(params[0] as string);
      return { rows: user ? [user] : [] };
    }
    if (s.includes('SELECT id FROM stores WHERE id = $1::uuid')) {
      return { rows: params[0] === STORE_A ? [{ id: STORE_A }] : [] };
    }
    if (s.includes('FROM products')) {
      return {
        rows: [
          { id: 'p-coke', name: 'Coca-Cola 20oz', barcode: COKE, cost_cents: 110, price_cents: 121 },
          { id: 'p-snickers', name: 'Snickers Bar', barcode: SNICKERS, cost_cents: 95, price_cents: 105 },
        ],
      };
    }
    if (s.includes('FROM store_inventory')) {
      return {
        rows: [
          { product_id: 'p-coke', on_hand: 20 },
          { product_id: 'p-snickers', on_hand: 2 },
        ],
      };
    }
    if (s.includes('FROM product_stores')) return { rows: [] };
    if (s.includes('FROM sales_imports') && s.includes('file_hash')) {
      return {
        rows: importHashes.has(params[1] as string)
          ? [{ id: 'imp-1', filename: 'sales.csv', created_at: '2026-12-12T00:00:00Z' }]
          : [],
      };
    }
    if (s.includes('INSERT INTO sales_imports')) {
      importHashes.add(params[2] as string); importMeta.set('imp-1', { file_name: params[1], file_hash: params[2], store_id: params[0] });
      return { rows: [{ id: 'imp-1' }] };
    }
    if (s.includes('INSERT INTO movements')) {
      movements.push(params);
      return { rows: [] };
    }
    if (
      s.includes('INSERT INTO pos_transactions') ||

      s.includes('INSERT INTO pos_events') ||
      s.includes('INSERT INTO audit_log')
    ) {
      return { rows: [] };
    }
    if (s.includes('import-overlap-check')) return { rows: postedLines.filter((l) => l.store_id === params[0] && l.file_hash !== params[1]) };
if (s.includes('INSERT INTO sales_import_lines')) {
const [import_id, , barcode, , qty, unit_price_cents, , status, , transaction_date, transaction_id] = params as any[];
if (status === 'posted') { const meta = importMeta.get(import_id); postedLines.push({ import_id, store_id: meta?.store_id, file_name: meta?.file_name ?? null, file_hash: meta?.file_hash, barcode, qty, unit_price_cents, transaction_date, transaction_id }); }
return { rows: [] };
}
throw new Error(`fake pool: unhandled SQL: ${s}`);
  };
  return {
    query,
    connect: async () => ({ query, release: () => undefined }),
  } as unknown as Pool;
}

const SESSIONS = new Map<string, Record<string, unknown>>([
  [
    hashToken('owner-token'),
    { id: 'u-owner', email: 'owner@example.com', name: 'Owner', role: 'owner', store_id: null },
  ],
  [
    hashToken('emp-token'),
    { id: 'u-emp', email: 'emp@example.com', name: 'Emp', role: 'employee', store_id: STORE_A },
  ],
]);

const CSV = [
  'UPC,Description,Qty Sold,Unit Price',
  `${COKE},Coca-Cola 20oz,12,1.21`,
  `${SNICKERS},Snickers Bar,5,1.05`,
  '012000000927,Pepsi 20oz,3,1.19',
  'bad-row,Nope,1,1.00',
].join('\n');

describe('sales import flow', () => {
  let server: ReturnType<Express['listen']>;
  let base: string;

  const call = async (path: string, token: string, body: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    const pool = fakePool();
    const app = express();
    app.use(express.json());
    app.use('/api/imports', requireAuth(pool), scopeEmployeeToStore(pool), importsRouter(pool));
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(() => server.close());

  it('employees cannot import', async () => {
    const res = await call('/api/imports/sales/preview', 'emp-token', {
      storeId: STORE_A,
      csvText: CSV,
    });
    expect(res.status).toBe(403);
  });

  it('preview classifies posted, over on-hand, unmatched and invalid', async () => {
    const { status, json } = await call('/api/imports/sales/preview', 'owner-token', {
      storeId: STORE_A,
      csvText: CSV,
    });
    expect(status).toBe(200);
    const lines = json.lines as { barcode: string; status: string }[];
    const byBarcode = Object.fromEntries(lines.map((l) => [l.barcode, l.status]));
    expect(byBarcode[COKE]).toBe('posted');
    expect(byBarcode[SNICKERS]).toBe('insufficient_stock');
    expect(byBarcode['012000000927']).toBe('unmatched');
    expect(byBarcode['badrow']).toBe('invalid'); // dashes stripped by parser
    const summary = json.summary as Record<string, unknown>;
    expect(summary.postedCount).toBe(1);
    expect(summary.totalUnits).toBe(12);
    // Revenue from file totals across readable rows: 12*121 + 5*105 + 3*119.
    expect(summary.totalCents).toBe(1452 + 525 + 357);
    expect(summary.revenueEstimated).toBe(false);
  });

  it('confirm posts only the posted line as a sale movement', async () => {
    const { status, json } = await call('/api/imports/sales', 'owner-token', {
      storeId: STORE_A,
      filename: 'sales.csv',
      csvText: CSV,
    });
    expect(status).toBe(201);
    expect(json.id).toBe('imp-1');
    expect(movements).toHaveLength(1);
    // [storeId, productId, qty_delta, cost_cents, note]
    expect(movements[0][1]).toBe('p-coke');
    expect(movements[0][2]).toBe(-12);
    expect(movements[0][3]).toBe(110);
  });

  it('the same file cannot be imported twice', async () => {
    const { status, json } = await call('/api/imports/sales', 'owner-token', {
      storeId: STORE_A,
      filename: 'sales.csv',
      csvText: CSV,
    });
    expect(status).toBe(409);
    expect(String(json.error)).toContain('already imported');
    expect(movements).toHaveLength(1);
  });
it('blocks overlapping dated import and allows non-overlapping', async () => {
const dated = (date: string, qty: number) => ['Date,UPC,Description,Qty Sold,Unit Price', `${date},${COKE},Coca-Cola 20oz,${qty},1.21`].join('\n');
const first = await call('/api/imports/sales', 'owner-token', { storeId: STORE_A, filename: 'overlap.csv', csvText: dated('2026-12-20', 2) });
expect(first.status, JSON.stringify(first.json)).toBe(201);
const overlapCsv = dated('2026-12-20', 2) + '\n';
const preview = await call('/api/imports/sales/preview', 'owner-token', { storeId: STORE_A, csvText: overlapCsv });
expect(preview.json.overlap?.reason).toBe('date_sku');
const blocked = await call('/api/imports/sales', 'owner-token', { storeId: STORE_A, filename: 'overlap.csv', csvText: overlapCsv });
expect(blocked.status).toBe(409);
expect(blocked.json.error).toBe('overlapping_import');
expect(blocked.json.message).toContain('double-counted');
const nextDay = await call('/api/imports/sales', 'owner-token', { storeId: STORE_A, filename: 'overlap.csv', csvText: dated('2026-12-21', 2) });
expect(nextDay.status).toBe(201);
});
it('blocks same transaction IDs in a different file', async () => {
const txnCsv = ['Transaction ID,UPC,Qty Sold,Unit Price', `TXN-9001,${COKE},1,1.21`].join('\n');
const first = await call('/api/imports/sales', 'owner-token', { storeId: STORE_A, filename: 'overlap.csv', csvText: txnCsv });
expect(first.status, JSON.stringify(first.json)).toBe(201);
const blocked = await call('/api/imports/sales', 'owner-token', { storeId: STORE_A, filename: 'overlap.csv', csvText: txnCsv + '\n' });
expect(blocked.status).toBe(409);
expect(blocked.json.overlap?.reason).toBe('transaction_id');
});
});
