import { Router } from 'express';
import { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { route, fail, uuid } from '../http';
import { parseSalesCsv, sha, SaleRow } from '../salesCsv';
import { withTransaction } from '../db';
import { applyPromotions } from '../promotions';
import { rowToPromotion } from './promotions';

async function preview(
  db: Pool | PoolClient,
  storeId: string,
  rows: SaleRow[],
) {
  const products = (
    await db.query('SELECT * FROM store_inventory WHERE store_id=$1', [storeId])
  ).rows;
  const known = new Map(products.map((p) => [p.barcode, p]));
  const seen = (
    await db.query(
      'SELECT transaction_id,line_id,fingerprint FROM imported_sales WHERE store_id=$1 AND transaction_id=ANY($2::text[])',
      [storeId, rows.map((r) => r.transactionId)],
    )
  ).rows;
  const fingerprints = new Map(
    seen.map((r) => [
      JSON.stringify([r.transaction_id, r.line_id]),
      r.fingerprint,
    ]),
  );
  const available = new Map(
    products.map((p) => [p.product_id, Number(p.on_hand)]),
  );
  return rows.map((r, i) => {
    const p = known.get(r.barcode);
    const old = fingerprints.get(JSON.stringify([r.transactionId, r.lineId]));
    let status = 'ready',
      error = '';
    if (old) {
      status = old === r.fingerprint ? 'duplicate' : 'error';
      if (status === 'error')
        error = 'Previously imported line has different values';
    } else if (!p) {
      status = 'error';
      error = 'Barcode is not stocked at this store';
    } else if ((available.get(p.product_id) ?? 0) < r.qty) {
      status = 'error';
      error = 'Insufficient stock';
    } else available.set(p.product_id, available.get(p.product_id)! - r.qty);
    return {
      ...r,
      row: i + 2,
      productId: p?.product_id,
      name: p?.name ?? '',
      costCents: p?.cost_cents ?? 0,
      status,
      error,
    };
  });
}
const importSchema = z.object({
  storeId: z.string().uuid(),
  csv: z.string().max(2_000_000),
});
export function salesRouter(pool: Pool) {
  const router = Router();
  router.post(
    '/sales/import/preview',
    route(async (req, res) => {
      const b = importSchema.parse(req.body);
      let rows: SaleRow[];
      try {
        rows = parseSalesCsv(b.csv);
      } catch (e) {
        return fail(400, (e as Error).message);
      }
      const items = await preview(pool, b.storeId, rows);
      res.json({
        rows: items,
        ready: items.filter((r) => r.status === 'ready').length,
        duplicates: items.filter((r) => r.status === 'duplicate').length,
        errors: items.filter((r) => r.status === 'error').length,
      });
    }),
  );
  router.post(
    '/sales/import/confirm',
    route(async (req, res) => {
      const b = importSchema
        .extend({ confirmed: z.literal(true) })
        .parse(req.body);
      let rows: SaleRow[];
      try {
        rows = parseSalesCsv(b.csv);
      } catch (e) {
        return fail(400, (e as Error).message);
      }
      const result = await withTransaction(async (client) => {
        // Serialize imports at this store and lock products in a stable order before reading stock.
        await client.query('SELECT id FROM stores WHERE id=$1 FOR UPDATE', [
          b.storeId,
        ]);
        await client.query(
          'SELECT id FROM products WHERE barcode=ANY($1::text[]) ORDER BY id FOR UPDATE',
          [rows.map((r) => r.barcode)],
        );
        const items = await preview(client, b.storeId, rows);
        if (items.some((r) => r.status === 'error'))
          fail(
            409,
            'Import changed or contains errors. Preview again; no rows were posted.',
          );
        const ready = items.filter((r) => r.status === 'ready');
        const previous = (
          await client.query(
            'SELECT transaction_id,occurred_at FROM pos_transactions WHERE transaction_id=ANY($1::text[])',
            [ready.map((r) => `csv:${b.storeId}:${r.transactionId}`)],
          )
        ).rows;
        for (const r of ready) {
          const old = previous.find(
            (p) => p.transaction_id === `csv:${b.storeId}:${r.transactionId}`,
          );
          if (old && new Date(old.occurred_at).toISOString() !== r.occurredAt)
            fail(
              409,
              'Transaction timestamp differs from previously imported lines',
            );
        }
        if (!ready.length) return { imported: 0, duplicates: items.length };
        const { rows: imports } = await client.query(
          'INSERT INTO sales_batches(store_id,file_hash,row_count,imported_by) VALUES($1,$2,$3,$4) RETURNING id',
          [b.storeId, sha(b.csv), ready.length, req.user!.id],
        );
        for (const r of ready) {
          await client.query(
            'INSERT INTO imported_sales(store_id,transaction_id,line_id,fingerprint,import_id) VALUES($1,$2,$3,$4,$5)',
            [
              b.storeId,
              r.transactionId,
              r.lineId,
              r.fingerprint,
              imports[0].id,
            ],
          );
          await client.query(
            `INSERT INTO movements(store_id,product_id,type,qty_delta,cost_cents,revenue_cents,source,occurred_at,note)
     VALUES($1,$2,'sale',$3,$4,$5,'csv',$6,$7)`,
            [
              b.storeId,
              r.productId,
              -r.qty,
              r.costCents,
              r.qty * r.priceCents,
              r.occurredAt,
              `CSV ${r.transactionId} / ${r.lineId}`,
            ],
          );
          await client.query(
            `INSERT INTO pos_transactions(transaction_id,store_id,total_cents,source,occurred_at)
     VALUES($1,$2,$3,'csv',$4) ON CONFLICT(transaction_id) DO UPDATE SET total_cents=pos_transactions.total_cents+EXCLUDED.total_cents`,
            [
              `csv:${b.storeId}:${r.transactionId}`,
              b.storeId,
              r.qty * r.priceCents,
              r.occurredAt,
            ],
          );
        }
        return {
          imported: ready.length,
          duplicates: items.length - ready.length,
        };
      }, pool);
      res.json(result);
    }),
  );
  router.get(
    '/sales/imports',
    route(async (req, res) =>
      res.json(
        (
          await pool.query(
            'SELECT id,row_count,created_at FROM sales_batches WHERE store_id=$1 ORDER BY created_at DESC LIMIT 100',
            [uuid(req.query.storeId)],
          )
        ).rows,
      ),
    ),
  );
  router.post(
    '/sales/simulate',
    route(async (req, res) => {
      const b = z
        .object({
          storeId: z.string().uuid(),
          transactionId: z.string().uuid(),
          lines: z
            .array(
              z.object({
                productId: z.string().uuid(),
                qty: z.number().int().min(1).max(100000),
              }),
            )
            .min(1)
            .max(500),
        })
        .parse(req.body);
      if (new Set(b.lines.map((l) => l.productId)).size !== b.lines.length)
        fail(400, 'Combine duplicate products into one line');
      const result = await withTransaction(async (client) => {
        const txid = `sim:${b.storeId}:${b.transactionId}`;
        const inserted = (
          await client.query(
            `INSERT INTO pos_transactions(transaction_id,store_id,total_cents,source) VALUES($1,$2,0,'simulated') ON CONFLICT(transaction_id) DO NOTHING RETURNING id`,
            [txid, b.storeId],
          )
        ).rows;
        if (!inserted.length) return { duplicate: true, totalCents: 0 };
        await client.query(
          'SELECT id FROM products WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
          [b.lines.map((l) => l.productId)],
        );
        const products = (
          await client.query(
            'SELECT * FROM store_inventory WHERE store_id=$1 AND product_id=ANY($2::uuid[])',
            [b.storeId, b.lines.map((l) => l.productId)],
          )
        ).rows;
        const map = new Map(products.map((p) => [p.product_id, p]));
        for (const l of b.lines) {
          if (!map.has(l.productId))
            fail(404, 'Product is not stocked at this store');
          if (map.get(l.productId).on_hand < l.qty)
            fail(409, `Insufficient stock for ${map.get(l.productId).name}`);
        }
        const promos = (
          await client.query(
            'SELECT * FROM promotions WHERE store_id=$1 AND active=TRUE',
            [b.storeId],
          )
        ).rows.map(rowToPromotion);
        const priced = applyPromotions(
          b.lines.map((l) => ({
            product_id: l.productId,
            qty: l.qty,
            unitPriceCents: map.get(l.productId).price_cents,
          })),
          promos,
        );
        for (const l of priced)
          await client.query(
            `INSERT INTO movements(store_id,product_id,type,qty_delta,cost_cents,revenue_cents,source,note)
    VALUES($1,$2,'sale',$3,$4,$5,'simulated',$6)`,
            [
              b.storeId,
              l.product_id,
              -l.qty,
              map.get(l.product_id).cost_cents,
              l.totalCents,
              `Simulated POS ${b.transactionId}`,
            ],
          );
        const totalCents = priced.reduce((n, l) => n + l.totalCents, 0),
          discountCents = priced.reduce((n, l) => n + l.discountCents, 0);
        await client.query(
          'UPDATE pos_transactions SET total_cents=$1,discount_cents=$2 WHERE transaction_id=$3',
          [totalCents, discountCents, txid],
        );
        return { duplicate: false, totalCents, discountCents };
      }, pool);
      res.json(result);
    }),
  );
  router.get(
    '/reports',
    route(async (req, res) => {
      const sid = uuid(req.query.storeId);
      const b = z
        .object({
          from: z.string().date(),
          to: z.string().date(),
          source: z
            .enum(['csv', 'csv-summary', 'simulated', 'manual'])
            .default('csv'),
        })
        .parse(req.query);
      if (b.from > b.to) fail(400, 'Start date must be before end date');
      const params = [sid, b.from, b.to, b.source];
      const { rows } = await pool.query(
        `SELECT p.id,p.name,p.barcode,
   COALESCE(SUM(-m.qty_delta) FILTER(WHERE m.type='sale'),0)::float8 AS units,
   COALESCE(SUM(m.revenue_cents) FILTER(WHERE m.type='sale'),0)::float8 AS revenue_cents,
   COALESCE(SUM(-m.qty_delta*m.cost_cents) FILTER(WHERE m.type='sale' AND m.revenue_cents IS NOT NULL),0)::float8 AS cogs_cents,
   COUNT(*) FILTER(WHERE m.type='sale' AND (m.revenue_cents IS NULL OR m.cost_cents IS NULL))::integer AS incomplete_sales,
   COALESCE(SUM(-m.qty_delta) FILTER(WHERE m.type IN ('shrinkage','damage','waste','expired','count-correction') AND m.qty_delta<0),0)::float8 AS loss_units,
   COALESCE(SUM(-m.qty_delta*COALESCE(m.cost_cents,p.cost_cents)) FILTER(WHERE m.type IN ('shrinkage','damage','waste','expired','count-correction') AND m.qty_delta<0),0)::float8 AS loss_cost_cents,
   COUNT(*) FILTER(WHERE m.qty_delta<0 AND m.type<>'sale' AND m.cost_cents IS NULL)::integer AS estimated_loss_rows
   FROM movements m JOIN products p ON p.id=m.product_id
   WHERE m.store_id=$1 AND COALESCE(m.occurred_at,m.created_at)>=($2::date::timestamp AT TIME ZONE 'UTC')
    AND COALESCE(m.occurred_at,m.created_at)<(($3::date+1)::timestamp AT TIME ZONE 'UTC')
    AND ((m.type='sale' AND m.source=$4) OR (m.type<>'sale' AND m.source='manual'))
   GROUP BY p.id ORDER BY p.name`,
        params,
      );
      const totals = rows.reduce(
        (a, r) => {
          for (const k of Object.keys(a)) a[k] += Number(r[k] ?? 0);
          return a;
        },
        {
          units: 0,
          revenue_cents: 0,
          cogs_cents: 0,
          incomplete_sales: 0,
          loss_units: 0,
          loss_cost_cents: 0,
          estimated_loss_rows: 0,
        } as Record<string, number>,
      );
      res.json({
        rows,
        totals: {
          ...totals,
          gross_profit_cents: totals.revenue_cents - totals.cogs_cents,
          after_loss_cents:
            totals.revenue_cents - totals.cogs_cents - totals.loss_cost_cents,
        },
        source: b.source,
        timezone: 'UTC',
      });
    }),
  );
  return router;
}
